/**
 * Conversion chance, server side (migration 387, docs/conversion-chance.md):
 * the reads behind the chat card and the check itself. Server-only.
 *
 * Every CRM read that decides what the customer has done (chat tag,
 * documents, cases, opt-out) goes through the CALLER's RLS client: the
 * check never learns more than the person asking could see. The service
 * role is used only for what RLS keeps from every client on purpose:
 * the AI key (ai_configs), the translation cache (message_translations,
 * 154), the spend ledger, and the score insert itself, which happens
 * after the caller's own client showed them the conversation.
 */
import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { translateText, translationModel } from '@/lib/ai/translate';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { notSalesChat } from '@/lib/ai/not-sales-chat';
import { UNPRICED_CALL_MICROS } from '@/lib/ai/model-prices';
import { refundAiSpend, reserveAiSpend } from '@/lib/ai/spend-cap';
import { AiError, type AiConfig } from '@/lib/ai/types';
import { looksLikeOpenRouterKey } from '@/lib/ai/embeddings';
import { assertAiTransfer } from '@/lib/privacy/ai-transfer';
import { TRANSLATE_MAX_CHARS } from '@/lib/translate/limits';

import { scoreWithSidecar } from './client';
import {
  CONVERSION_MAX_FRESH_TRANSLATIONS,
  CONVERSION_MODEL_VERSION,
  CONVERSION_TRANSLATE_CONCURRENCY,
} from './constants';
import {
  blend,
  buildTranscript,
  caseSetsFactor,
  furthestCase,
  lastMessages,
  needsTranslation,
  pickTurns,
  storedTurns,
  type CaseRow,
  type TaamulSignals,
  type TranscriptMessage,
} from './taamul';
import { scoreFromRow, type ConversionScore } from './view';

/** The purpose in the AI transfer register (224). */
export const CONVERSION_PURPOSE = 'conversion_score';

/** Messages read to find the last turns (some are empty or media). */
const MESSAGE_READ_LIMIT = 200;

export const SCORE_COLUMNS =
  'id, created_at, requested_by, model_p, taamul_p, band, turns, factors, model_version';

/** The workspace switch, read with the caller's client (members read it). */
export async function readConversionEnabled(
  db: SupabaseClient,
  accountId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('conversion_settings')
    .select('enabled')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw new Error(`conversion_settings read: ${error.code}`);
  return data?.enabled === true;
}

/**
 * The OpenAI key the model runs on: the chat key when the provider is
 * OpenAI, else the separate embeddings key (an OpenAI key, 030). Null
 * when neither: the model's OpenAI backend has nothing else to use.
 */
export function openAiKeyOf(
  config: Pick<
    AiConfig,
    'provider' | 'apiKey' | 'embeddingsApiKey' | 'embeddingsProvider'
  >
): string | null {
  if (config.provider === 'openai' && config.apiKey) return config.apiKey;
  // An OpenRouter embeddings key is never sent to OpenAI: not by its
  // provider, and not by its shape should the provider column be wrong.
  if ((config.embeddingsProvider ?? 'openai') !== 'openai') return null;
  const key = config.embeddingsApiKey || null;
  return key && !looksLikeOpenRouterKey(key) ? key : null;
}

/**
 * Whether a usable OpenAI key is saved, without decrypting it (the card's
 * status line): the AI switch on and an OpenAI chat key or an embeddings
 * key. Service role: ai_configs is admin-only under RLS (057).
 */
export async function hasOpenAiKey(accountId: string): Promise<boolean> {
  try {
    const read = (columns: string) =>
      supabaseAdmin()
        .from('ai_configs')
        .select(columns)
        .eq('account_id', accountId)
        .maybeSingle();
    const base = 'provider, is_active, api_key, embeddings_api_key';
    let { data, error } = await read(`${base}, embeddings_provider`);
    // Migration 395's column; a pre-395 database holds OpenAI keys only.
    if (
      error &&
      (error.code === '42703' || error.code === 'PGRST204') &&
      (error.message ?? '').includes('embeddings_provider')
    ) {
      ({ data, error } = await read(base));
    }
    const row = data as unknown as {
      provider?: string | null;
      is_active?: boolean | null;
      api_key?: string | null;
      embeddings_api_key?: string | null;
      embeddings_provider?: string | null;
    } | null;
    if (error || !row || row.is_active !== true) return false;
    return (
      (row.provider === 'openai' && !!row.api_key) ||
      (!!row.embeddings_api_key &&
        (row.embeddings_provider ?? 'openai') === 'openai')
    );
  } catch {
    return false;
  }
}

/** The latest scores of a chat (newest first), through the caller's RLS. */
export async function readScores(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  limit = 10
): Promise<ConversionScore[]> {
  const { data, error } = await db
    .from('conversation_conversion_scores')
    .select(SCORE_COLUMNS)
    .eq('account_id', accountId)
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`conversion scores read: ${error.code}`);
  const rows = (data ?? []) as { requested_by: string | null }[];
  const names = await memberNames(
    db,
    accountId,
    rows.map((r) => r.requested_by).filter((x): x is string => !!x)
  );
  return rows.flatMap((r) => {
    const s = scoreFromRow(r, names);
    return s ? [s] : [];
  });
}

async function memberNames(
  db: SupabaseClient,
  accountId: string,
  ids: string[]
): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const { data } = await db
    .from('profiles')
    .select('user_id, full_name')
    .eq('account_id', accountId)
    .in('user_id', unique);
  return new Map(
    ((data ?? []) as { user_id: string; full_name: string | null }[])
      .filter((p) => p.full_name)
      .map((p) => [p.user_id, p.full_name as string])
  );
}

/** The conversation columns a check needs (read through the caller's RLS). */
export interface CheckConversation {
  id: string;
  account_id: string;
  contact_id: string;
  chat_sub_tag_id: string | null;
}

/** Cases read per check, newest opened first. */
const CASE_READ_LIMIT = 200;

/**
 * The customer's progress, by ONE fixed rule whoever asks, so the same
 * chat scores the same for everyone. The service role reads, scoped to
 * the chat's workspace, and only after the caller's own RLS client showed
 * them the chat (the route): the contact's opt-out and do-not-contact
 * stamps, the documents the customer sent IN THIS CHAT (seen by whoever
 * sees the chat), and every case of the contact. A case changes the score
 * only through a floor or cap; that case's id is stored with the score
 * and 387's SELECT policy then shows the row only to people who can read
 * that case (`case_rls_can_read`). A read that fails counts as "nothing
 * known" (no adjustment) and is logged.
 */
export async function loadSignals(
  admin: SupabaseClient,
  conv: CheckConversation,
  messages: readonly TranscriptMessage[]
): Promise<TaamulSignals> {
  const [contact, docs, cases] = await Promise.all([
    admin
      .from('contacts')
      .select('opted_out_at, do_not_contact_at')
      .eq('account_id', conv.account_id)
      .eq('id', conv.contact_id)
      .maybeSingle(),
    admin
      .from('customer_documents')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', conv.account_id)
      .eq('conversation_id', conv.id)
      .eq('source', 'chat'),
    admin
      .from('cases')
      .select('id, stage, outcome, closed_at')
      .eq('account_id', conv.account_id)
      .eq('contact_id', conv.contact_id)
      .order('opened_at', { ascending: false })
      .order('id', { ascending: true })
      .limit(CASE_READ_LIMIT),
  ]);
  for (const [name, r] of [
    ['contact', contact],
    ['documents', docs],
    ['cases', cases],
  ] as const) {
    if (r.error)
      console.error(`[conversion] ${name} read failed: ${r.error.code ?? '-'}`);
  }
  const c = (contact.data ?? null) as {
    opted_out_at: string | null;
    do_not_contact_at: string | null;
  } | null;
  const best = cases.error
    ? null
    : furthestCase((cases.data ?? []) as CaseRow[]);
  return {
    optedOut: !!c?.opted_out_at,
    doNotContact: !!c?.do_not_contact_at,
    bankChosen: !!conv.chat_sub_tag_id,
    documents: docs.error ? 0 : (docs.count ?? 0),
    caseState: best?.state ?? null,
    caseId: best && caseSetsFactor(best.state) ? best.id : null,
    ...lastMessages(messages),
  };
}

/** A loaded message plus the line it arrived on; never sent or stored. */
type ReadMessage = TranscriptMessage & { channel_id?: string | null };

/** The chat's messages, newest MESSAGE_READ_LIMIT, through the caller's RLS. */
export async function readMessages(
  db: SupabaseClient,
  conversationId: string
): Promise<ReadMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select(
      'id, sender_type, content_type, content_text, created_at, channel_id'
    )
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(MESSAGE_READ_LIMIT);
  if (error) throw new Error(`messages read: ${error.code}`);
  return (data ?? []) as ReadMessage[];
}

/** Only the lines of the messages `readMessages` would load (same order, limit). */
export async function readChannelIds(
  db: SupabaseClient,
  conversationId: string
): Promise<(string | null)[]> {
  const { data, error } = await db
    .from('messages')
    .select('channel_id')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(MESSAGE_READ_LIMIT);
  if (error) throw new Error(`messages read: ${error.code}`);
  return ((data ?? []) as { channel_id?: string | null }[]).map(
    (r) => r.channel_id ?? null
  );
}

/**
 * True when any of these messages came in on an HR line: the same
 * per-channel check as the knowledge learner. An unreadable answer throws.
 */
export async function onAnyHrLine(
  admin: SupabaseClient,
  conversationId: string,
  channels: readonly (string | null | undefined)[]
): Promise<boolean> {
  const distinct = new Set(
    channels.filter((c): c is string => typeof c === 'string' && c !== '')
  );
  for (const channel of distinct)
    if (
      await notSalesChat(admin, {
        conversationId,
        inboxDepartment: null,
        inboundChannelId: channel,
        readOnly: true,
      })
    )
      return true;
  return false;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
}

/**
 * The whole translation step's budget: with the sidecar's 60 s it stays
 * inside the route's maxDuration (120 s).
 */
export const TRANSLATE_BUDGET_MS = 25_000;
/** A translation is not started with less time than this left. */
const TRANSLATE_MIN_MS = 2_000;

/**
 * English for the Arabic turns: the cached `message_translations` row
 * when its hash still matches (154), else a fresh translation with the
 * inbox's own Translate code (English on `model_small`), cached and its
 * usage logged as `translate`. At most CONVERSION_MAX_FRESH_TRANSLATIONS
 * fresh ones, all within TRANSLATE_BUDGET_MS (each call's timeout is the
 * time left; one finishing late is ignored). A turn left without English
 * is sent as a placeholder (`buildTranscript`), never in Arabic.
 */
export async function englishFor(
  admin: SupabaseClient,
  config: AiConfig,
  accountId: string,
  conversationId: string,
  turns: readonly TranscriptMessage[],
  budgetMs = TRANSLATE_BUDGET_MS
): Promise<{ english: Map<string, string>; untranslated: number }> {
  const deadline = Date.now() + budgetMs;
  const english = new Map<string, string>();
  const wanted = turns.filter(needsTranslation);
  const result = () => {
    const done = new Map(english);
    return {
      english: done,
      untranslated: wanted.filter((m) => !done.has(m.id)).length,
    };
  };
  const arabic = wanted.filter(
    (m) => (m.content_text ?? '').length <= TRANSLATE_MAX_CHARS
  );
  if (arabic.length === 0) return result();

  const hashes = new Map(arabic.map((m) => [m.id, sha256(m.content_text!)]));
  const { data: cached, error } = await admin
    .from('message_translations')
    .select('message_id, source_hash, translated_text')
    .eq('lang', 'en')
    .in(
      'message_id',
      arabic.map((m) => m.id)
    );
  if (error)
    console.error(`[conversion] translation cache read failed: ${error.code}`);
  for (const row of (cached ?? []) as {
    message_id: string;
    source_hash: string;
    translated_text: string | null;
  }[]) {
    if (row.translated_text && hashes.get(row.message_id) === row.source_hash)
      english.set(row.message_id, row.translated_text);
  }

  const fresh = arabic
    .filter((m) => !english.has(m.id))
    .slice(0, CONVERSION_MAX_FRESH_TRANSLATIONS);
  let closed = false;
  const work = mapLimit(fresh, CONVERSION_TRANSLATE_CONCURRENCY, async (m) => {
    const left = deadline - Date.now();
    if (closed || left < TRANSLATE_MIN_MS) return;
    try {
      const { text, model, usage } = await translateText({
        config,
        text: m.content_text!,
        target: 'en',
        timeoutMs: left,
      });
      if (!closed) english.set(m.id, text);
      // 154's trigger fills account_id and conversation_id from the message.
      const { error: writeErr } = await admin
        .from('message_translations')
        .upsert(
          {
            message_id: m.id,
            lang: 'en',
            source_hash: hashes.get(m.id),
            translated_text: text,
            provider: config.provider,
            model,
            account_id: accountId,
            conversation_id: conversationId,
          },
          { onConflict: 'message_id,lang' }
        );
      if (writeErr)
        console.error(
          `[conversion] translation cache write failed: ${writeErr.code}`
        );
      void logAiUsage(admin, {
        accountId,
        conversationId,
        mode: 'translate',
        provider: config.provider,
        model,
        usage,
      });
    } catch (err) {
      await logFailedAiUsage(supabaseAdmin, err, {
        accountId,
        conversationId,
        mode: 'translate',
        provider: config.provider,
        model: translationModel(config, 'en'),
      });
      // A refused transfer refuses the whole check: nothing else may go.
      if (err instanceof AiError && err.code === 'transfer_basis_required')
        throw err;
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
    closed = true;
  }
  return result();
}

/**
 * What one check is counted as against the daily AI spend cap (360):
 * every OpenAI call the sidecar makes at the unpriced rate (2 probes,
 * then an embedding and a metrics call per scored prefix, at most 12).
 */
export const CHECK_SPEND_MICROS = UNPRICED_CALL_MICROS * (2 + 2 * 12);

export class ConversionError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code);
  }
}

/** The sidecar's codes, as the API answers them. */
function sidecarFailure(code: string): ConversionError {
  if (code === 'not_configured' || code === 'unauthorized')
    return new ConversionError('conversion_not_configured', 503);
  if (code === 'unreachable')
    return new ConversionError('conversion_unreachable', 503);
  if (code === 'busy') return new ConversionError('conversion_busy', 503);
  if (code === 'timeout') return new ConversionError('conversion_timeout', 504);
  if (code === 'openai_key_rejected')
    return new ConversionError('openai_key_rejected', 502);
  if (code === 'openai_rate_limited' || code === 'openai_unreachable')
    return new ConversionError('openai_unavailable', 502);
  return new ConversionError('conversion_failed', 502);
}

/**
 * One check: transcript (translated, redacted) → transfer register →
 * spend cap → sidecar → blend → stored row. Throws ConversionError or
 * AiError (transfer refused, spend cap) for the route to answer. The
 * stored row is read back through the CALLER's client: when its case
 * floor or cap comes from a case the caller cannot read, 387's policy
 * hides it and `score` is null (`hidden`).
 */
export async function runConversionCheck(args: {
  db: SupabaseClient;
  admin: SupabaseClient;
  config: AiConfig;
  openAiApiKey: string;
  accountId: string;
  userId: string;
  conversation: CheckConversation;
  now?: Date;
}): Promise<{ score: ConversionScore | null; hidden: boolean }> {
  const { db, admin, config, accountId, conversation } = args;
  const all = await readMessages(db, conversation.id);
  const turns = pickTurns(all);
  if (turns.length === 0) throw new ConversionError('no_messages', 422);
  // A chat that arrived on an HR line is not a sales chat: before any
  // translation, provider call, spend or sidecar call.
  if (
    await onAnyHrLine(
      admin,
      conversation.id,
      all.map((x) => x.channel_id)
    )
  )
    throw new ConversionError('not_sales_chat', 409);

  const signals = await loadSignals(admin, conversation, all);
  const { english } = await englishFor(
    admin,
    config,
    accountId,
    conversation.id,
    turns
  );
  const transcript = buildTranscript(turns, english);

  // The sidecar sends this text to OpenAI on the workspace's key.
  await assertAiTransfer(
    { accountId, provider: 'openai' },
    CONVERSION_PURPOSE,
    CONVERSION_MODEL_VERSION,
    transcript.reduce((n, t) => n + t.message.length, 0)
  );

  const spend = await reserveAiSpend(
    admin,
    accountId,
    CHECK_SPEND_MICROS
  ).catch(() => ({
    allowed: false,
    degraded: true as const,
    reservation: null,
  }));
  if (!spend.allowed)
    throw new AiError(
      spend.degraded
        ? 'The daily AI spend limit could not be checked, so the AI was not called.'
        : "Today's AI spend limit for this workspace has been reached.",
      { code: 'ai_spend_cap', status: 429 }
    );

  const outcome = await scoreWithSidecar({
    conversation: transcript,
    openAiApiKey: args.openAiApiKey,
  });
  if (!outcome.ok) {
    if (!outcome.mayHaveSpent) await refundAiSpend(admin, spend.reservation);
    console.error(`[conversion] sidecar refused: ${outcome.code}`);
    throw sidecarFailure(outcome.code);
  }

  const result = blend(
    outcome.result.finalProbability,
    signals,
    args.now ?? new Date()
  );
  const { data, error } = await admin
    .from('conversation_conversion_scores')
    .insert({
      account_id: accountId,
      conversation_id: conversation.id,
      requested_by: args.userId,
      model_p: outcome.result.finalProbability,
      taamul_p: result.taamulPercent,
      band: result.band,
      turns: storedTurns(outcome.result.turns),
      factors: result.factors,
      model_version: outcome.result.model,
      case_ids: signals.caseId ? [signals.caseId] : [],
    })
    .select('id')
    .single();
  if (error) {
    console.error(`[conversion] score insert failed: ${error.code}`);
    throw new ConversionError(
      error.hint === 'PERSONAL_CHAT' ? 'personal_chat' : 'store_failed',
      error.hint === 'PERSONAL_CHAT' ? 409 : 500
    );
  }
  const id = (data as { id?: unknown } | null)?.id;
  if (typeof id !== 'string') throw new ConversionError('store_failed', 500);
  const { data: seen, error: readErr } = await db
    .from('conversation_conversion_scores')
    .select(SCORE_COLUMNS)
    .eq('id', id)
    .maybeSingle();
  if (readErr) throw new ConversionError('store_failed', 500);
  if (!seen) return { score: null, hidden: true };
  const names = await memberNames(db, accountId, [args.userId]);
  const score = scoreFromRow(seen, names);
  if (!score) throw new ConversionError('store_failed', 500);
  return { score, hidden: false };
}
