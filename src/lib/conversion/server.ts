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
import { UNPRICED_CALL_MICROS } from '@/lib/ai/model-prices';
import { refundAiSpend, reserveAiSpend } from '@/lib/ai/spend-cap';
import { AiError, type AiConfig } from '@/lib/ai/types';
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
  caseStateOf,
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
  config: Pick<AiConfig, 'provider' | 'apiKey' | 'embeddingsApiKey'>
): string | null {
  if (config.provider === 'openai' && config.apiKey) return config.apiKey;
  return config.embeddingsApiKey || null;
}

/**
 * Whether a usable OpenAI key is saved, without decrypting it (the card's
 * status line): the AI switch on and an OpenAI chat key or an embeddings
 * key. Service role: ai_configs is admin-only under RLS (057).
 */
export async function hasOpenAiKey(accountId: string): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin()
      .from('ai_configs')
      .select('provider, is_active, api_key, embeddings_api_key')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error || !data || data.is_active !== true) return false;
    return (
      (data.provider === 'openai' && !!data.api_key) ||
      !!data.embeddings_api_key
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

/**
 * The customer's progress, read through the CALLER's RLS client. A read
 * that fails counts as "nothing known" (no adjustment) and is logged:
 * the model's estimate still stands on its own.
 */
export async function loadSignals(
  db: SupabaseClient,
  conv: CheckConversation,
  messages: readonly TranscriptMessage[]
): Promise<TaamulSignals> {
  const [contact, docs, cases] = await Promise.all([
    db
      .from('contacts')
      .select('opted_out_at, do_not_contact_at')
      .eq('id', conv.contact_id)
      .maybeSingle(),
    db
      .from('customer_documents')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', conv.account_id)
      .eq('contact_id', conv.contact_id),
    db
      .from('cases')
      .select('stage, outcome')
      .eq('account_id', conv.account_id)
      .eq('contact_id', conv.contact_id)
      .limit(50),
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
  return {
    optedOut: !!c?.opted_out_at,
    doNotContact: !!c?.do_not_contact_at,
    bankChosen: !!conv.chat_sub_tag_id,
    documents: docs.error ? 0 : (docs.count ?? 0),
    caseState: cases.error
      ? null
      : caseStateOf((cases.data ?? []) as CaseRow[]),
    ...lastMessages(messages),
  };
}

/** The chat's messages, newest MESSAGE_READ_LIMIT, through the caller's RLS. */
export async function readMessages(
  db: SupabaseClient,
  conversationId: string
): Promise<TranscriptMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('id, sender_type, content_type, content_text, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(MESSAGE_READ_LIMIT);
  if (error) throw new Error(`messages read: ${error.code}`);
  return (data ?? []) as TranscriptMessage[];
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
 * English for the Arabic turns: the cached `message_translations` row
 * when its hash still matches (154), else a fresh translation with the
 * inbox's own Translate code (English on `model_small`), cached and its
 * usage logged as `translate`. At most CONVERSION_MAX_FRESH_TRANSLATIONS
 * fresh ones; a turn that is not translated goes in Arabic.
 */
export async function englishFor(
  admin: SupabaseClient,
  config: AiConfig,
  accountId: string,
  conversationId: string,
  turns: readonly TranscriptMessage[]
): Promise<{ english: Map<string, string>; untranslated: number }> {
  const english = new Map<string, string>();
  const arabic = turns.filter(
    (m) =>
      needsTranslation(m) &&
      (m.content_text ?? '').length <= TRANSLATE_MAX_CHARS
  );
  let untranslated = turns.filter(needsTranslation).length - arabic.length;
  if (arabic.length === 0) return { english, untranslated };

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

  const fresh = arabic.filter((m) => !english.has(m.id));
  const now = fresh.slice(0, CONVERSION_MAX_FRESH_TRANSLATIONS);
  untranslated += fresh.length - now.length;
  await mapLimit(now, CONVERSION_TRANSLATE_CONCURRENCY, async (m) => {
    try {
      const { text, model, usage } = await translateText({
        config,
        text: m.content_text!,
        target: 'en',
      });
      english.set(m.id, text);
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
      untranslated += 1;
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
  return { english, untranslated };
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
 * AiError (transfer refused, spend cap) for the route to answer.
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
}): Promise<ConversionScore> {
  const { db, admin, config, accountId, conversation } = args;
  const all = await readMessages(db, conversation.id);
  const turns = pickTurns(all);
  if (turns.length === 0) throw new ConversionError('no_messages', 422);

  const signals = await loadSignals(db, conversation, all);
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
    })
    .select(SCORE_COLUMNS)
    .single();
  if (error) {
    console.error(`[conversion] score insert failed: ${error.code}`);
    throw new ConversionError(
      error.hint === 'PERSONAL_CHAT' ? 'personal_chat' : 'store_failed',
      error.hint === 'PERSONAL_CHAT' ? 409 : 500
    );
  }
  const names = await memberNames(db, accountId, [args.userId]);
  const score = scoreFromRow(data, names);
  if (!score) throw new ConversionError('store_failed', 500);
  return score;
}
