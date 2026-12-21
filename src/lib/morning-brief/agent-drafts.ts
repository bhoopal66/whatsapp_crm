/**
 * Drafts approved on WhatsApp (458, bhoopal 2026-12-18). When the workspace
 * has switched it on, the 9:00 brief carries up to `WA_DRAFTS_MAX` numbered
 * AI drafts for the chats that need a reply most; the person answers the
 * number for automatic messages with "1", "1 3" or "all" (approve.ts) and
 * those drafts go to the customers.
 *
 * Drafts are written here with the service role, from the chat's own
 * messages (never notes, never a personal chat or an opted-out customer,
 * never a chat that is not a sales chat: ai/not-sales-chat.ts),
 * through `generateReply` with purpose `morning_brief` (assertAiTransfer)
 * and logged as `morning_brief` usage. Fails closed: a draft that could not
 * be written is left out, and the brief goes without it.
 *
 * Server-only; `admin` is the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAiConfig } from '@/lib/ai/config';
import { aiContextMessageLimit, buildSystemPrompt } from '@/lib/ai/defaults';
import {
  buildDraftMessages,
  type DraftMessageRow,
} from '@/lib/ai/draft-prompt';
import { generateReply } from '@/lib/ai/generate';
import { notSalesChat } from '@/lib/ai/not-sales-chat';
import type { AiConfig } from '@/lib/ai/types';
import { logAiUsage } from '@/lib/ai/usage';

import { FOLLOW_UP_PROMPT_NOTE } from './follow-up';
import { draftsOnOpen } from './reasons';
import { BRIEF_PURPOSE, BRIEF_USAGE_MODE } from './summarize';
import type { BriefChatItem, BriefItem } from './types';
import { voiceNoteTexts, withVoiceText, type VoiceRow } from './voice-notes';

/** Drafts in one WhatsApp brief (numbered 1 to 9 by 458's CHECK). */
export const WA_DRAFTS_MAX = 3;
/**
 * A draft longer than this is left out rather than cut: the person
 * approves exactly the words they read, and three fit one message.
 */
export const WA_DRAFT_MAX_CHARS = 400;

export interface WaDraft {
  n: number;
  conversationId: string;
  contactId: string;
  name: string | null;
  text: string;
}

/** The chats that get a draft: urgent first, then high, then quiet ones. */
export function pickForDrafts(items: readonly BriefItem[]): BriefChatItem[] {
  const order = { urgent: 0, high: 1, regular: 2 } as const;
  return items
    .filter(
      (i): i is BriefChatItem =>
        i.kind === 'chat' && !!i.contactId && draftsOnOpen(i)
    )
    .map((item, at) => ({ item, at }))
    .sort(
      (a, b) => order[a.item.priority] - order[b.item.priority] || a.at - b.at
    )
    .map((x) => x.item)
    .slice(0, WA_DRAFTS_MAX);
}

/** What the WhatsApp brief adds below the list. */
export function draftsMessage(drafts: readonly WaDraft[]): string {
  if (drafts.length === 0) return '';
  const nums = drafts.map((d) => d.n).join(', ');
  const out = [
    '*DRAFTS READY*',
    `Reply with a number (${nums}) or ALL to send them to the customers. Nothing goes until you reply.`,
  ];
  for (const d of drafts) {
    out.push('', `${d.n}. ${d.name ?? 'Customer'}`, d.text);
  }
  return out.join('\n');
}

export interface AgentDraftDeps {
  loadConfig: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<AiConfig | null>;
  generate: typeof generateReply;
  logUsage: typeof logAiUsage;
  voiceTexts: typeof voiceNoteTexts;
}

const defaultDeps: AgentDraftDeps = {
  loadConfig: (db, accountId) =>
    loadAiConfig(db, accountId, { requireActive: true }),
  generate: generateReply,
  logUsage: logAiUsage,
  voiceTexts: (db, input) => voiceNoteTexts(db, input),
};

/**
 * Whether the chat is the sales team's: its department inbox and the
 * number its last customer message came in on. A check that cannot be
 * read is a no.
 */
async function isSalesChat(
  admin: SupabaseClient,
  accountId: string,
  conversationId: string
): Promise<boolean> {
  try {
    const { data: chat, error } = await admin
      .from('conversations')
      .select('inbox_department, channel_id')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error || !chat) return false;
    const { data: last, error: lastError } = await admin
      .from('messages')
      .select('channel_id')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastError) return false;
    const why = await notSalesChat(admin, {
      conversationId,
      inboxDepartment: chat.inbox_department ?? null,
      inboundChannelId: last?.channel_id ?? chat.channel_id ?? null,
      readOnly: true,
    });
    return why === null;
  } catch {
    return false;
  }
}

async function draftOne(
  admin: SupabaseClient,
  accountId: string,
  config: AiConfig,
  item: BriefChatItem,
  deps: AgentDraftDeps
): Promise<string | null> {
  const conversationId = item.conversationId as string;
  if (!(await isSalesChat(admin, accountId, conversationId))) return null;
  const { data, error } = await admin
    .from('messages')
    .select(
      'id, sender_type, content_type, content_text, media_url, created_at, status'
    )
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(aiContextMessageLimit());
  if (error) return null;
  const voiceRows = (data ?? []) as VoiceRow[];
  const rows: DraftMessageRow[] = withVoiceText(
    voiceRows,
    await deps.voiceTexts(admin, { accountId, conversationId, rows: voiceRows })
  );
  const messages = buildDraftMessages({ rows, contactName: item.name });
  if (!messages) return null;
  const quiet = item.reasons.includes('quiet');
  const usage = {
    accountId,
    conversationId,
    mode: BRIEF_USAGE_MODE,
    provider: config.provider,
    model: config.model,
  } as const;
  try {
    const out = await deps.generate({
      config,
      systemPrompt: buildSystemPrompt({
        userPrompt: config.systemPrompt,
        mode: 'draft',
        notes: [
          'Keep the reply under 300 characters: it is read and approved on a phone.',
          ...(quiet ? [FOLLOW_UP_PROMPT_NOTE] : []),
        ],
      }),
      messages,
      purpose: BRIEF_PURPOSE,
    });
    await deps.logUsage(admin, { ...usage, usage: out.usage }).catch(() => {});
    const text = out.text.trim();
    return text && text.length <= WA_DRAFT_MAX_CHARS ? text : null;
  } catch {
    return null;
  }
}

/**
 * Deletes one person's drafts of the day that nobody has answered yet.
 * Called before new ones are kept, and when the brief that carried them
 * was not sent: a number must never stand for words the person did not
 * read. False when it could not be done.
 */
export async function dropReadyDrafts(
  admin: SupabaseClient,
  args: { accountId: string; userId: string; localDate: string }
): Promise<boolean> {
  try {
    const { error } = await admin
      .from('morning_brief_drafts')
      .delete()
      .eq('account_id', args.accountId)
      .eq('user_id', args.userId)
      .eq('local_date', args.localDate)
      .eq('status', 'ready');
    if (!error) return true;
    console.error('[morning-brief] drafts not deleted', error.code ?? '');
  } catch (err) {
    console.error(
      '[morning-brief] drafts not deleted',
      err instanceof Error ? err.name : 'error'
    );
  }
  return false;
}

/**
 * Writes the drafts of one person's brief and keeps them numbered for
 * today. Returns the ones kept; [] when AI is not set up, nothing needs
 * one, or an earlier try's drafts could not be cleared.
 */
export async function makeBriefDrafts(
  admin: SupabaseClient,
  args: {
    accountId: string;
    userId: string;
    localDate: string;
    items: readonly BriefItem[];
  },
  overrides: Partial<AgentDraftDeps> = {}
): Promise<WaDraft[]> {
  const deps = { ...defaultDeps, ...overrides };
  // First, whatever comes of it: a rebuild of today's brief replaces
  // today's numbers (its first try did not arrive, so nobody read them),
  // unless some of them were answered already: those numbers stay theirs.
  const { count, error: readError } = await admin
    .from('morning_brief_drafts')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', args.accountId)
    .eq('user_id', args.userId)
    .eq('local_date', args.localDate)
    .neq('status', 'ready');
  if (readError || (count ?? 0) > 0) return [];
  if (!(await dropReadyDrafts(admin, args))) return [];

  const picked = pickForDrafts(args.items);
  if (picked.length === 0) return [];
  let config: AiConfig | null = null;
  try {
    config = await deps.loadConfig(admin, args.accountId);
  } catch {
    return [];
  }
  if (!config) return [];

  const drafts: WaDraft[] = [];
  for (const item of picked) {
    const text = await draftOne(admin, args.accountId, config, item, deps);
    if (!text) continue;
    drafts.push({
      n: drafts.length + 1,
      conversationId: item.conversationId as string,
      contactId: item.contactId as string,
      name: item.name,
      text,
    });
  }
  if (drafts.length === 0) return [];

  const { error } = await admin.from('morning_brief_drafts').insert(
    drafts.map((d) => ({
      account_id: args.accountId,
      user_id: args.userId,
      local_date: args.localDate,
      n: d.n,
      conversation_id: d.conversationId,
      contact_id: d.contactId,
      text: d.text,
    }))
  );
  if (error) {
    console.error('[morning-brief] drafts not kept', error.code ?? '');
    // An answer that got lost may have kept them.
    await dropReadyDrafts(admin, args);
    return [];
  }
  return drafts;
}
