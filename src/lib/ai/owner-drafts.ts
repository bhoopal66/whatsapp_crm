import type { SupabaseClient } from '@supabase/supabase-js';
import { loadAiConfig } from './config';
import { buildConversationContext } from './context';
import { loadCampaignContext } from './auto-reply';
import { salesChatOnce } from './not-sales-chat';
import { simulateBotReply } from './simulate';
import { logAiUsage, logFailedAiUsage } from './usage';
import type { AiConfig } from './types';

/**
 * Owner drafts (migration 432): in a chat a person owns, once the
 * customer has waited the account's `owner_draft_minutes` unanswered,
 * the AI writes a DRAFT for that person to send, edit or discard. This
 * job never sends anything.
 *
 * Every candidate gets exactly one `ai_reply_events` row with one of
 * these outcomes, on every path (a thrown error included):
 * `ai_owner_draft_candidates` skips a chat with such a row since its
 * waiting began, so the row is what stops the job retrying (and paying
 * for) the same waiting period every minute. Written directly, never
 * through `recordOutcome`, which would overwrite the chat's
 * `ai_last_outcome` that explains the auto-reply.
 */
export const OWNER_DRAFT_OUTCOMES = [
  'owner_draft_written',
  'owner_draft_skipped',
  'owner_draft_failed',
] as const;
export type OwnerDraftOutcome = (typeof OWNER_DRAFT_OUTCOMES)[number];

export interface OwnerDraftSummary {
  /** Accounts with the setting on and the AI usable. */
  accounts: number;
  candidates: number;
  drafted: number;
  skipped: number;
  failed: number;
}

interface Candidate {
  conversation_id: string;
  contact_id: string;
  owner_id: string;
  channel_id: string | null;
  last_customer_message_id: string;
  last_customer_at: string;
  waiting_since: string;
}

interface Result {
  outcome: OwnerDraftOutcome;
  /** A reason code, a store answer or an error: never customer text. */
  detail: string;
}

const DEFAULT_LIMIT = 10;

/**
 * A run stops STARTING new accounts and candidates after this long. The
 * cron's single-flight lock goes stale after 10 minutes; a run past that
 * lets the next one start, which picks the same chats (their events are
 * written after the model call) and pays for the model twice. Chats left
 * unstarted get no event row, so the next run takes them.
 */
const RUN_BUDGET_MS = 4 * 60_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Never throws. Logs no customer text and no draft. */
export async function runOwnerDrafts(
  db: SupabaseClient,
  opts: {
    now?: () => Date;
    perAccountLimit?: number;
    runBudgetMs?: number;
  } = {}
): Promise<OwnerDraftSummary> {
  const summary: OwnerDraftSummary = {
    accounts: 0,
    candidates: 0,
    drafted: 0,
    skipped: 0,
    failed: 0,
  };
  const now = opts.now ?? (() => new Date());
  const limit = opts.perAccountLimit ?? DEFAULT_LIMIT;
  const deadline = now().getTime() + (opts.runBudgetMs ?? RUN_BUDGET_MS);
  const overBudget = () => now().getTime() >= deadline;
  try {
    const { data, error } = await db
      .from('ai_configs')
      .select('account_id')
      .not('owner_draft_minutes', 'is', null);
    if (error) {
      console.error('[owner drafts] accounts not read:', error.message);
      return summary;
    }
    for (const row of (data ?? []) as { account_id: string }[]) {
      if (overBudget()) break;
      await runAccount(db, row.account_id, now, limit, summary, overBudget);
    }
  } catch (err) {
    console.error('[owner drafts] run stopped:', errorMessage(err));
  }
  return summary;
}

async function runAccount(
  db: SupabaseClient,
  accountId: string,
  now: () => Date,
  limit: number,
  summary: OwnerDraftSummary,
  overBudget: () => boolean
): Promise<void> {
  let config: AiConfig | null;
  try {
    // Null when the AI is off or has no key. Not `auto_reply_enabled`:
    // owner drafts have their own switch.
    config = await loadAiConfig(db, accountId);
  } catch (err) {
    console.error('[owner drafts] config not loaded:', {
      accountId,
      error: errorMessage(err),
    });
    return;
  }
  if (!config || config.ownerDraftMinutes === null) return;
  summary.accounts++;

  const { data, error } = await db.rpc('ai_owner_draft_candidates', {
    p_account_id: accountId,
    p_now: now().toISOString(),
    p_wait_minutes: config.ownerDraftMinutes,
    p_limit: limit,
  });
  if (error) {
    console.error('[owner drafts] candidates not read:', {
      accountId,
      error: error.message,
    });
    return;
  }
  // One at a time: each is a model call on the account's own key.
  for (const candidate of (data ?? []) as Candidate[]) {
    if (overBudget()) return;
    summary.candidates++;
    let result: Result;
    try {
      result = await draftFor(db, accountId, config, candidate);
    } catch (err) {
      // Recorded like any other path: without the event the next run
      // would pay for the same waiting period again.
      result = {
        outcome: 'owner_draft_failed',
        detail: errorMessage(err).slice(0, 200),
      };
    }
    if (result.outcome === 'owner_draft_written') summary.drafted++;
    else if (result.outcome === 'owner_draft_skipped') summary.skipped++;
    else summary.failed++;
    await recordEvent(db, accountId, candidate.conversation_id, result);
  }
}

async function recordEvent(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  result: Result
): Promise<void> {
  try {
    const { error } = await db.from('ai_reply_events').insert({
      account_id: accountId,
      conversation_id: conversationId,
      outcome: result.outcome,
      detail: result.detail,
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error('[owner drafts] event not recorded:', {
      conversationId,
      outcome: result.outcome,
      error: errorMessage(err),
    });
  }
}

const skipped = (detail: string): Result => ({
  outcome: 'owner_draft_skipped',
  detail,
});

async function draftFor(
  db: SupabaseClient,
  accountId: string,
  config: AiConfig,
  c: Candidate
): Promise<Result> {
  const conversationId = c.conversation_id;

  // HR, IT and accounts chats are not the sales bot's to answer.
  const sales = await salesChatOnce(() => db, {
    conversationId,
    inboundChannelId: c.channel_id,
  })();
  if (sales.error) {
    return {
      outcome: 'owner_draft_failed',
      detail: `sales check: ${sales.error}`.slice(0, 200),
    };
  }
  if (sales.personal) return skipped('personal_chat');
  if (sales.notSales) return skipped(`not_sales: ${sales.notSales}`);

  // The unanswered turn must be text: a photo or a voice note waiting
  // would otherwise be "answered" by a reply to an older question.
  const messages = await buildConversationContext(db, conversationId);
  if (messages.length === 0 || messages.at(-1)!.role !== 'user') {
    return skipped('nothing_to_answer');
  }

  const { data: conv, error: convErr } = await db
    .from('conversations')
    .select('campaign_broadcast_id')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (convErr) throw new Error(`conversation read: ${convErr.message}`);
  const broadcastId =
    (conv as { campaign_broadcast_id: string | null } | null)
      ?.campaign_broadcast_id ?? null;
  const campaign = broadcastId
    ? await loadCampaignContext(db, accountId, broadcastId)
    : null;

  // simulateBotReply adds the live bot's prompt notes itself (partner
  // banks, the open question), so none are passed here.
  const usageArgs = {
    accountId,
    conversationId,
    mode: 'owner_draft' as const,
    provider: config.provider,
  };
  const result = await simulateBotReply({
    db,
    accountId,
    config,
    messages,
    purpose: 'owner_draft',
    campaign,
  }).catch(async (err) => {
    // Billed even when the answer was cut off or empty.
    await logFailedAiUsage(() => db, err, {
      ...usageArgs,
      model: config.model,
    });
    throw err;
  });
  // A routed reply logs each generation under the model that ran it,
  // including one that a knowledge gate then overruled.
  const spent =
    result.kind === 'model'
      ? (result.routing?.generations ?? [
          { model: config.model, usage: result.usage },
        ])
      : result.kind === 'gate'
        ? (result.routing?.generations ?? [])
        : [];
  for (const g of spent) {
    await logAiUsage(db, { ...usageArgs, model: g.model, usage: g.usage });
  }

  let draft: string;
  if (result.kind === 'sensitive') {
    // The bot's own warning about sensitive data.
    draft = result.reply;
  } else if (result.kind === 'gate') {
    return skipped(`handoff: ${result.handoffReason}`);
  } else if (result.handoff) {
    return skipped(`handoff: ${result.handoffReason ?? 'model'}`);
  } else {
    draft = result.reply;
  }
  if (!draft.trim()) return skipped('empty_reply');

  // The one atomic "still unanswered, still theirs" check.
  const { data: answer, error: storeErr } = await db.rpc(
    'ai_owner_draft_store',
    {
      p_conversation_id: conversationId,
      p_owner_id: c.owner_id,
      p_customer_message_id: c.last_customer_message_id,
      p_draft: draft,
    }
  );
  if (storeErr) throw new Error(`draft store: ${storeErr.message}`);
  if (answer !== 'stored') return skipped(String(answer));

  await bellOwner(db, accountId, c, config.ownerDraftMinutes!);
  return { outcome: 'owner_draft_written', detail: 'stored' };
}

/** One bell for the owner. A failed bell is logged; the draft stands. */
async function bellOwner(
  db: SupabaseClient,
  accountId: string,
  c: Candidate,
  minutes: number
): Promise<void> {
  try {
    const { data: contact } = await db
      .from('contacts')
      .select('name, phone')
      .eq('id', c.contact_id)
      .eq('account_id', accountId)
      .maybeSingle();
    const ct = contact as { name: string | null; phone: string | null } | null;
    const who = ct?.name?.trim() || ct?.phone?.trim() || 'a customer';
    const { error } = await db.from('notifications').insert({
      account_id: accountId,
      user_id: c.owner_id,
      type: 'ai_owner_draft',
      // The bell opens the chat from conversation_id.
      conversation_id: c.conversation_id,
      contact_id: c.contact_id,
      actor_user_id: null,
      title: `The AI drafted a reply for ${who}`,
      body: `${who} has waited over ${minutes} minutes. Open the chat to send, edit or discard the draft.`,
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error('[owner drafts] bell failed:', {
      conversationId: c.conversation_id,
      error: errorMessage(err),
    });
  }
}
