// ============================================================
// The provider-agnostic inbound pipeline.
//
// One inbound message becomes CRM state here: contact dedup,
// conversation resolution, idempotent persistence, then the fan-out to
// Flows -> automations -> AI auto-reply -> outbound webhooks.
//
// This lived inside `app/api/whatsapp/webhook/route.ts` while Whapi was
// the only transport. It moved out when the Meta Cloud API was added
// back alongside it (migration 046): an account can now receive on two
// numbers, and BOTH routes have to produce identical CRM state. Two
// copies of a 900-line pipeline would have diverged inside a month.
//
// What each route still owns is authentication and tenancy, because
// they are genuinely different:
//
//   whapi -> a shared secret in the callback URL resolves the account;
//            the payload's channel_id is only cross-checked.
//   meta  -> `metadata.phone_number_id` selects the account and the
//            X-Hub-Signature-256 HMAC over the raw body proves it.
//
// By the time anything here runs, that is settled: the caller passes a
// resolved `WhatsAppChannel` with decrypted credentials, and every
// invariant below (the idempotency boundary, the status ladder, the
// flow-consumption rule) applies identically to both providers.
// ============================================================

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { downloadMedia, getMediaUrl } from '@/lib/whatsapp/provider';
import {
  mirrorInboundMedia,
  mirrorKey,
} from '@/lib/whatsapp/mirror-inbound-media';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { shouldRenameContact } from '@/lib/contacts/inbound-name';
import { reopenClosedConversation } from '@/lib/conversations/reopen';
import type {
  NormalizedInboundMessage,
  NormalizedStatus,
  NormalizedStatusValue,
} from '@/lib/whatsapp/inbound';
import {
  describeMetaFailure,
  FAILURE_REASON_MAX,
} from '@/lib/whatsapp/meta-failure';
import {
  settleBroadcastAfterCorrection,
  settleBroadcastAfterLateFailure,
} from '@/lib/whatsapp/broadcast-core';
import { missingColumn } from '@/lib/ai/config';
import { buildHandoffSummary } from '@/lib/ai/handoff';
import { buildConversationContext } from '@/lib/ai/context';
import { analysisText, boundStoredText } from '@/lib/text/linear';
import type { WhatsAppChannel } from '@/lib/whatsapp/channels';
import {
  InboundPersistError,
  type InboundPersistStage,
} from '@/lib/whatsapp/inbound-persist-error';
import { isLateMessage } from '@/lib/whatsapp/late-message';
import type { SupabaseClient } from '@supabase/supabase-js';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { closesBurst, noteTaken } from '@/lib/ai/stranded';
import {
  salesAnswersOff,
  salesChatOnce,
  withLate,
} from '@/lib/ai/not-sales-chat';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import { watchInboundMessage } from '@/lib/ai/typesafe-watch';
import { autoTagFromInsights } from '@/lib/insights/auto-tag';
import {
  classifyCampaignReply,
  tagInterestedReply,
} from '@/lib/broadcasts/reply-class';
import { runInboundInsights } from '@/lib/insights/inbound';
import { suggestReminderForMessage } from '@/lib/reminders/suggest';
import { handleHrInboundMessage } from '@/lib/hr/agents/inbound';
import { recordHrStop } from '@/lib/hr/agents/stop';
import { autoOpenRecruiterChat } from '@/lib/hr/auto-open';
import { recordHrDelivery } from '@/lib/hr/automsg/delivery';
import { getInsightSettings, insightsAvailable } from '@/lib/insights/settings';
import { dispatchInboundToJourney } from '@/lib/journeys/host/inbound';
import {
  adLeadSourceToCapture,
  setLeadSourceIfEmpty,
} from '@/lib/leads/lead-source';
import { enqueueInboundPush, shouldPushInbound } from '@/lib/push/inbound';
import { assignChatFromCallHistory } from '@/lib/pbx/assign-from-calls';
import {
  BROADCAST_POOL_KEY,
  assignBroadcastReply,
  loadAssignmentSettings,
  rotateAssign,
} from '@/lib/assignment/rotation';
import {
  customerDocumentKind,
  recordCustomerDocument,
} from '@/lib/customer-docs/record';
import {
  fileWithDurableCopy,
  isOwnStorageUrl,
} from '@/lib/customer-docs/filing-copy';
import { noteDigestStop } from '@/lib/desk/digest';
import { noteCsatReply } from '@/lib/cases/csat';
import { noteLeadCustomerMessage } from '@/lib/cases/lead-customer-message';
import { routeDeskDocument } from '@/lib/desk/route-inbound';

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a side branch that is only valid
// from the early states (pending / sent) — once the message has been
// delivered or read, a later "failed" status event is a bug in the
// gateway's pipeline or a spoof attempt and must be ignored. It is not
// the last word either: a gateway may report an ack error, retry, and
// deliver. `delivered` and `read` correct it (migration 291); `sent`
// does not. Ignoring them kept the bubble red, and staff sent again.
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const;

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s);
  return idx < 0 ? -1 : idx;
}

// messages.status climbs the same ladder in the CHECK's own vocabulary
// (migration 001: sending, sent, delivered, read, failed). Each receipt
// lists the states it may overwrite, and the list goes into the
// UPDATE's WHERE rather than a read-then-write: Meta posts receipts
// concurrently and out of order, each in its own after(), and a late
// `sent` used to land on messages already delivered or read. 'pending'
// (Whapi's queued state) is not in the CHECK, so it lists nothing and
// is skipped rather than sent as an empty IN ().
const MESSAGE_STATUS_PREDECESSORS: Record<
  NormalizedStatusValue,
  readonly string[]
> = {
  pending: [],
  sent: ['sending'],
  delivered: ['sending', 'sent', 'failed'],
  read: ['sending', 'sent', 'delivered', 'failed'],
  failed: ['sending', 'sent'],
};

// broadcast_recipients.status gets the same treatment in its own
// vocabulary (migration 001's CHECK: the ladder above plus 'failed').
// A compare-and-set on the status the handler had read used to drop a
// concurrent 'read' whenever 'delivered' committed first: both read
// 'sent', and the second UPDATE matched nothing, and nothing repaired it.
// With the predecessors in the WHERE a higher receipt lands whichever
// commits first, and a lower one arriving late matches nothing.
// 'replied' is never overwritten, 'failed' only by a delivery; 'pending'
// moves nothing. SQL mirror: reconcile_broadcast_recipient_statuses (291).
const RECIPIENT_STATUS_PREDECESSORS: Record<
  NormalizedStatusValue,
  readonly string[]
> = {
  pending: [],
  sent: ['pending'],
  delivered: ['pending', 'sent', 'failed'],
  read: ['pending', 'sent', 'delivered', 'failed'],
  failed: ['pending', 'sent'],
};

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 *   - Out of `failed`, only proof of delivery is accepted.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent';
  }
  if (current === 'failed') {
    return incoming === 'delivered' || incoming === 'read';
  }
  const ci = ladderLevel(current);
  const ii = ladderLevel(incoming);
  if (ii < 0) return false; // unknown incoming status
  if (ci < 0) return true; // unknown current — accept anything on the ladder
  return ii > ci;
}

/** What `messages.failure_reason` holds after this receipt (292). */
function messageFailureReason(status: NormalizedStatus): string | null {
  if (status.status !== 'failed' || !status.error) return null;
  return describeMetaFailure(
    status.error.code,
    status.error.title,
    status.error.details
  ).slice(0, FAILURE_REASON_MAX);
}

export interface StatusUpdateResult {
  /** A message or a campaign recipient of this account carries the id. */
  matched: boolean;
  /** A read or write failed, so the receipt may not be applied. */
  failed: boolean;
}

export async function handleStatusUpdate(
  status: NormalizedStatus,
  // The account whose credentials authenticated this callback. Every
  // write below is confined to it: a message id is only as unique as
  // the gateway that minted it, and a tenant holding its OWN valid
  // webhook secret must not be able to rewrite another account's
  // delivery ticks (or fire its webhooks) by posting that account's
  // message ids. Optional only for older callers.
  accountId?: string
): Promise<StatusUpdateResult> {
  // 1) Mirror onto messages. The normaliser has already mapped the
  //    gateway's vocabulary onto the CRM's, and
  //    MESSAGE_STATUS_PREDECESSORS keeps the write forward-only and
  //    inside the CHECK constraint. message_id is NOT unique (migration
  //    009 — ids repeat across numbers), so this resolves 0..N rows —
  //    inside this account — and updates those.
  let rowsQuery = supabaseAdmin()
    .from('messages')
    .select(
      'id, conversation_id, ai_generated, sender_type, conversations!inner(account_id, personal_owner_id)'
    )
    .eq('message_id', status.messageId);
  if (accountId)
    rowsQuery = rowsQuery.eq('conversations.account_id', accountId);
  const { data: msgRows, error: msgLookupErr } = await rowsQuery.limit(50);

  if (msgLookupErr) {
    console.error('Error resolving message for status update:', msgLookupErr);
  }
  const rows = (msgRows ?? []) as StatusMessageRow[];

  // The rows this receipt actually moved. A replay, or a receipt that
  // arrived after a later one, moves nothing — and so tells no webhook
  // subscriber anything and hands no thread over.
  let moved: StatusMessageRow[] = [];
  let failed = Boolean(msgLookupErr);
  const predecessors = MESSAGE_STATUS_PREDECESSORS[status.status] ?? [];
  if (rows.length > 0 && predecessors.length > 0) {
    const { data: updated, error: msgErr } = await supabaseAdmin()
      .from('messages')
      // Why, when the gateway said (Meta only); a receipt that corrects an
      // earlier 'failed' takes its reason away (292).
      .update({
        status: status.status,
        failure_reason: messageFailureReason(status),
      })
      .in(
        'id',
        rows.map((r) => r.id)
      )
      .in('status', [...predecessors])
      .select('id');
    if (msgErr) {
      failed = true;
      console.error('Error updating message status:', msgErr);
    } else {
      const movedIds = new Set(
        ((updated ?? []) as Array<{ id: string }>).map((r) => r.id)
      );
      moved = rows.filter((r) => movedIds.has(r.id));
    }
  }

  // Webhook fan-out for this status change happens at the END of this
  // handler (after the broadcast mirror below), so a slow subscriber
  // endpoint can't delay the broadcast_recipients update.

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003), again only within this account. The
  //    aggregate trigger on broadcast_recipients re-derives the parent
  //    broadcast's sent/delivered/read/failed counts automatically.
  //
  //    A receipt that arrives before its row carries the wamid finds
  //    nothing here and is not retried; migration 066's reconcile
  //    replays it from the cost ledger (end of each delivery pass and
  //    every broadcast cron tick).
  const tsIso = new Date(parseInt(status.timestamp) * 1000).toISOString();

  let recipientQuery = supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status, broadcast_id, broadcasts!inner(account_id)')
    .eq('whatsapp_message_id', status.messageId);
  if (accountId) {
    recipientQuery = recipientQuery.eq('broadcasts.account_id', accountId);
  }
  const { data: recipient, error: recFetchErr } = await recipientQuery
    .limit(1)
    .maybeSingle();
  const recipientPredecessors =
    RECIPIENT_STATUS_PREDECESSORS[status.status] ?? [];

  if (recFetchErr) {
    failed = true;
    console.error('Error fetching broadcast recipient:', recFetchErr);
  } else if (
    recipient &&
    recipientPredecessors.length > 0 &&
    // A cheap pre-filter on the status just read — forward-only on the
    // success ladder, and `failed` only from pre-delivered states. The
    // UPDATE's WHERE below is what actually enforces it.
    isValidStatusTransition(recipient.status, status.status)
  ) {
    const update: Record<string, unknown> = { status: status.status };
    if (status.status === 'sent' && !('sent_at' in update))
      update.sent_at = tsIso;
    if (status.status === 'delivered') update.delivered_at = tsIso;
    if (status.status === 'read') update.read_at = tsIso;
    // A delivered message failed at nothing: the reason an earlier
    // 'failed' left goes too, or the page shows it beside the tick.
    if (status.status === 'delivered' || status.status === 'read') {
      update.error_message = null;
    }
    // Why, when the gateway said (Meta only). Without it the detail
    // page shows '-' and offers Retry failed, which for most of these
    // codes only fails again.
    if (status.status === 'failed' && status.error) {
      update.error_message = describeMetaFailure(
        status.error.code,
        status.error.title,
        status.error.details
      );
    }

    const { data: flipped, error: recUpdateErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update(update)
      .eq('id', recipient.id)
      // Forward-only in SQL: a concurrent receipt may have moved the
      // row since it was read (see RECIPIENT_STATUS_PREDECESSORS).
      .in('status', [...recipientPredecessors])
      .select('id');

    if (recUpdateErr) {
      failed = true;
      console.error('Error updating broadcast recipient status:', recUpdateErr);
    } else if ((flipped ?? []).length > 0 && recipient.broadcast_id) {
      if (status.status === 'failed') {
        await settleBroadcastAfterLateFailure(
          supabaseAdmin(),
          recipient.broadcast_id
        );
      } else if (recipient.status === 'failed') {
        await settleBroadcastAfterCorrection(
          supabaseAdmin(),
          recipient.broadcast_id
        );
      }
    }
  }

  // 3) A reply the AI bot sent that WhatsApp then refused: the bot
  //    believes it answered, so nobody else will unless the thread is
  //    handed over (two bot replies lost to 131031 sat unassigned).
  if (status.status === 'failed') {
    const handled = new Set<string>();
    for (const row of moved) {
      if (row.ai_generated !== true || handled.has(row.conversation_id)) {
        continue;
      }
      handled.add(row.conversation_id);
      const owner = accountId ?? rowAccountId(row);
      if (owner) {
        await handOffUndeliveredBotReply(owner, row.conversation_id, status);
      }
    }
  }

  // 4) HR automated messages (migration 212): the receipt onto the HR
  //    outbox row. After the broadcast mirror, so it cannot delay it;
  //    only bot messages pay the round trip. Never throws. Not written:
  //    the receipt is retried (the function only moves forward).
  const hr = await recordHrDelivery({ accountId, status, at: tsIso, rows });
  if (hr === false) failed = true;

  // 5) Webhook fan-out for messages we store (inbox / API sends).
  //    Runs last so a slow subscriber can't delay the mirrors above.
  //    Never for a chat on somebody's own number.
  const first = moved.find((row) => !rowIsPersonal(row));
  if (first) {
    const ownerAccountId = accountId ?? rowAccountId(first);
    if (ownerAccountId) {
      await dispatchWebhookEvent(
        supabaseAdmin(),
        ownerAccountId,
        'message.status_updated',
        {
          whatsapp_message_id: status.messageId,
          conversation_id: first.conversation_id,
          status: status.status,
        }
      );
    }
  }

  return { matched: rows.length > 0 || Boolean(recipient), failed };
}

interface StatusMessageRow {
  id: string;
  conversation_id: string;
  ai_generated?: boolean | null;
  sender_type?: string | null;
  conversations: unknown;
}

function rowIsPersonal(row: StatusMessageRow): boolean {
  const rawConv = row.conversations;
  const conv = (Array.isArray(rawConv) ? rawConv[0] : rawConv) as
    { personal_owner_id?: string | null } | null | undefined;
  return !!conv?.personal_owner_id;
}

function rowAccountId(row: StatusMessageRow): string | undefined {
  // PostgREST returns a many-to-one embed as a single object, but the
  // client's generated types widen every embed to an array. Handle
  // both shapes rather than trusting either.
  const rawConv = row.conversations;
  const conv = (Array.isArray(rawConv) ? rawConv[0] : rawConv) as
    { account_id: string } | null | undefined;
  return conv?.account_id;
}

/**
 * Hand a thread to a person because WhatsApp refused a reply the AI
 * bot sent. The same hand-off the bot makes itself in auto-reply.ts,
 * reason `error`: the bot stops on this thread, the configured hand-off
 * agent gets it (assigning notifies them), and the note says why. No
 * farewell — it would go out on the number that just failed.
 *
 * Once per thread: one already handed off is left alone, and the write
 * is conditional so a replayed receipt cannot hand it off twice. Never
 * throws — this runs on the status webhook's path.
 */
async function handOffUndeliveredBotReply(
  accountId: string,
  conversationId: string,
  status: NormalizedStatus
): Promise<void> {
  try {
    const db = supabaseAdmin();
    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (convErr) {
      console.error('[status] handoff lookup failed:', convErr.message);
      return;
    }
    if (!conv || conv.ai_autoreply_disabled) return;

    const { data: aiConfig } = await db
      .from('ai_configs')
      .select('handoff_agent_id')
      .eq('account_id', accountId)
      .maybeSingle();
    const handoffAgentId =
      (aiConfig as { handoff_agent_id?: string | null } | null)
        ?.handoff_agent_id ?? null;
    const assign = Boolean(handoffAgentId && !conv.assigned_agent_id);

    const why = status.error
      ? describeMetaFailure(
          status.error.code,
          status.error.title,
          status.error.details
        )
      : 'WhatsApp reported it as failed.';
    const summary = buildHandoffSummary({
      messages: await buildConversationContext(db, conversationId).catch(
        () => []
      ),
      replyCount: conv.ai_reply_count ?? 0,
      reason: 'error',
      reasonText: `WhatsApp did not deliver the bot's last reply — ${why}`,
    });

    let write = db
      .from('conversations')
      .update({
        ai_autoreply_disabled: true,
        ai_handoff_summary: summary,
        ai_handoff_reason: 'error',
        // Important until a person acts (migration 078).
        ai_attention_at: new Date().toISOString(),
        ...(assign ? { assigned_agent_id: handoffAgentId } : {}),
      })
      .eq('id', conversationId)
      .eq('ai_autoreply_disabled', false);
    // Never stomp an assignment made since the read above.
    if (assign) write = write.is('assigned_agent_id', null);
    const { error: updErr } = await write;
    if (updErr) {
      console.error('[status] handoff update failed:', {
        conversationId,
        error: updErr.message,
      });
    }
  } catch (err) {
    console.error(
      '[status] handoff after a failed bot reply threw:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast, and stamp the conversation with
 * that campaign (migration 048) — the Campaign inbox lists
 * conversations by it, and the AI auto-reply reads it to know which
 * campaign message the customer is answering.
 *
 * Returns the campaign this message was the FIRST reply to, the
 * recipient row it flagged (campaign reply sorting stores the reply's
 * class on it, migration 148), and the flow it asks to be continued by
 * (migration 054), or null when the
 * message answers no campaign — a second reply to the same campaign is
 * null too, because the recipient row is already `replied`. The flow
 * runner starts that flow exactly once, on this first reply.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
/** Meaning triggers are on for this workspace (Jev available and the
 *  Smart insights switch set). Never throws: the settings read falls
 *  back to off. */
async function meaningTriggersOn(accountId: string): Promise<boolean> {
  if (!insightsAvailable(accountId)) return false;
  return (await getInsightSettings(accountId)).meaningTriggersEnabled;
}

/** Campaign reply sorting's budget on the inbound path, its reads
 *  included (it runs ahead of a follow-up flow). */
const CAMPAIGN_REPLY_CLASS_DEADLINE_MS = 1500;

/** Whether the customer has written in this chat after `at`; a failed read says no. */
async function wroteSince(
  conversationId: string,
  at: string
): Promise<boolean> {
  const { data } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .gt('created_at', at)
    .limit(1);
  return (data ?? []).length > 0;
}

async function flagBroadcastReplyIfAny(
  accountId: string,
  contactId: string,
  conversationId: string,
  /** Set for a message that came late: when it was written. */
  writtenAt: string | null
): Promise<{
  recipientId: string;
  broadcastId: string;
  followUpFlowId: string | null;
  replyAssigneeId: string | null;
} | null> {
  try {
    // Most recent outbound broadcast in this account that hasn't
    // been replied to yet. Account-scoped so a shared inbox reply
    // marks the broadcast as replied regardless of which teammate
    // sent it.
    let sentTo = supabaseAdmin()
      .from('broadcast_recipients')
      .select(
        'id, status, broadcast_id, broadcasts!inner(account_id, follow_up_flow_id, reply_assignee_id)'
      )
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .in('status', ['sent', 'delivered', 'read']);
    // Nobody answers a campaign before it went out to them.
    if (writtenAt) sentTo = sentTo.lte('sent_at', writtenAt);
    const { data: recs, error } = await sentTo
      .order('created_at', { ascending: false })
      .limit(1);

    if (error || !recs || recs.length === 0) return null;

    const row = recs[0];
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id);

    if (updErr) {
      console.error('Error marking broadcast recipient replied:', updErr);
      return null;
    }

    const { error: convErr } = await supabaseAdmin()
      .from('conversations')
      .update({
        campaign_broadcast_id: row.broadcast_id,
        campaign_replied_at: new Date().toISOString(),
      })
      .eq('id', conversationId);
    if (convErr) {
      console.error('Error stamping conversation with campaign:', convErr);
    }

    // PostgREST types an embedded to-one relation as an object or an
    // array depending on how it inferred the FK; read it either way.
    const parent = (
      Array.isArray(row.broadcasts) ? row.broadcasts[0] : row.broadcasts
    ) as
      | {
          follow_up_flow_id?: string | null;
          reply_assignee_id?: string | null;
        }
      | null
      | undefined;
    return {
      recipientId: row.id,
      broadcastId: row.broadcast_id,
      followUpFlowId: parent?.follow_up_flow_id ?? null,
      replyAssigneeId: parent?.reply_assignee_id ?? null,
    };
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err);
    return null;
  }
}

/**
 * A campaign that names a person (broadcasts.reply_assignee_id, migration
 * 404): its FIRST reply hands the chat to that person, unless a colleague
 * who can still work it holds it. Unlike the rotation below, an engaged
 * chat (human_engaged_at) is NOT skipped: the admin chose this person for
 * this campaign. The SQL decides under the row lock: a company chat that
 * is unassigned, or still held by someone who has left, and a person who
 * is still live staff. A held chat is asked about too, for that reason:
 * only the database knows whether its holder has left. True only when the
 * chat went to them; false (nobody named, held by a live colleague,
 * refused, failed) lets the pool run. Awaited inside the route's after();
 * never throws.
 */
export async function assignBroadcastReplyToNamed(
  accountId: string,
  conversation: { id: string },
  campaign: { broadcastId: string; replyAssigneeId: string | null }
): Promise<boolean> {
  if (!campaign.replyAssigneeId) return false;
  try {
    const result = await assignBroadcastReply(supabaseAdmin(), {
      accountId,
      conversationId: conversation.id,
      broadcastId: campaign.broadcastId,
    });
    if (result.reason === 'error') {
      console.error(
        '[webhook] broadcast reply assignment failed:',
        result.error
      );
    }
    return result.reason === 'assigned';
  } catch (err) {
    console.error('[webhook] broadcast reply assignment failed:', err);
    return false;
  }
}

/**
 * Broadcast first-reply rotation (migration 236): the FIRST reply to a
 * campaign hands a chat nobody holds to the next person of the account's
 * broadcast pool (empty = every live agent and team leader), when the
 * account's `broadcast_rotation_enabled` is on. Runs after the call-
 * history pick, so the customer's last caller wins; the SQL re-checks
 * under the row lock that the chat is still unassigned and unengaged.
 * Awaited inside the route's after(); never throws.
 */
export async function rotateBroadcastReply(
  accountId: string,
  conversation: {
    id: string;
    assigned_agent_id?: string | null;
    human_engaged_at?: string | null;
  }
): Promise<void> {
  if (conversation.assigned_agent_id || conversation.human_engaged_at) return;
  try {
    const db = supabaseAdmin();
    const settings = await loadAssignmentSettings(db, accountId);
    if (!settings.broadcastRotationEnabled) return;
    const result = await rotateAssign(db, {
      accountId,
      conversationId: conversation.id,
      poolKey: BROADCAST_POOL_KEY,
      candidates: settings.broadcastPool,
    });
    if (result.reason === 'error') {
      console.error('[webhook] broadcast reply rotation failed:', result.error);
    }
  } catch (err) {
    console.error('[webhook] broadcast reply rotation failed:', err);
  }
}

/**
 * Resolve a WhatsApp message id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install, or one
 * sent from the operator's phone before the channel was connected).
 */
async function lookupInternalIdByWhatsAppId(
  whatsappMessageId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', whatsappMessageId)
    .eq('conversation_id', conversationId)
    .maybeSingle();
  if (error) {
    console.error(
      '[inbound] lookupInternalIdByWhatsAppId failed:',
      error.message
    );
    return null;
  }
  return data?.id ?? null;
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
async function handleReaction(
  message: NormalizedInboundMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction;
  if (!reaction?.targetMessageId) return;

  const targetInternalId = await lookupInternalIdByWhatsAppId(
    reaction.targetMessageId,
    conversationId
  );
  if (!targetInternalId) {
    console.warn(
      '[inbound] reaction target message not found; skipping',
      reaction.targetMessageId
    );
    return;
  }

  // Empty emoji = the customer removed their reaction.
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId);
    if (delError) {
      console.error('[inbound] reaction delete failed:', delError.message);
    }
    return;
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    );
  if (upsertError) {
    console.error('[inbound] reaction upsert failed:', upsertError.message);
  }
}

/** How much of the pipeline a message gets (module 017a). */
export interface ProcessMessageOptions {
  /**
   * false: persist the message to the inbox (row, unread bump, thread
   * number, re-open) and stop — no campaign follow-up, Flows,
   * automations, AI reply, outbound webhooks or TypeSafe watch. For a
   * sender over the webhook rate limit, whose message must never be
   * lost but must not be answered either. Default true.
   *
   * The outbound `conversation.created` webhook still fires when the
   * message opens a brand-new thread: it is emitted before this cut-off,
   * and the conversation does exist.
   */
  fanOut?: boolean;
  /**
   * 'throw': a message that could not be stored throws
   * `InboundPersistError`, so a durable caller retries it. Only before the
   * idempotency boundary; after it nothing changes, bar a candidate's STOP
   * that could not be recorded (stage `opt_out`, thrown once all else ran).
   * Default: the failure is logged and swallowed.
   */
  onPersistFailure?: 'throw';
  /**
   * A durable caller runs this event again. A message already stored then
   * still owes its STOP stamp, if it is one; nothing else is repeated. Not
   * set for a gateway's own replay, which repeats nothing at all.
   */
  retry?: boolean;
}

/** Whether it was stored as a new message: not a replay's, nor a reaction. */
export async function processMessage(
  message: NormalizedInboundMessage,
  accountId: string,
  configOwnerUserId: string,
  channel: WhatsAppChannel,
  later?: Promise<unknown>[],
  options: ProcessMessageOptions = {}
): Promise<boolean> {
  const result = { stored: false, stopOwed: false };
  await runInboundMessage(
    message,
    accountId,
    configOwnerUserId,
    channel,
    later,
    options,
    result
  );
  if (result.stopOwed && options.onPersistFailure === 'throw')
    throw new InboundPersistError('opt_out');
  return result.stored;
}

async function runInboundMessage(
  incoming: NormalizedInboundMessage,
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp channel; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  // The number this arrived on, credentials already decrypted. Carries
  // the gateway to pull media bytes from, the provider stamped onto the
  // message row, and the per-channel media-mirror opt-out (migration
  // 039).
  channel: WhatsAppChannel,
  // Work that must finish inside the route's after() but need not hold
  // up the next message of the same delivery (TypeSafe's watch, then
  // Smart insights). The route awaits it after its loop; without it, it
  // is awaited here.
  later: Promise<unknown>[] | undefined,
  options: ProcessMessageOptions,
  // `stopOwed`: a STOP could not be recorded.
  result: { stored: boolean; stopOwed: boolean }
) {
  // WhatsApp allows 65,536 characters; only a forged callback has more.
  const message: NormalizedInboundMessage = {
    ...incoming,
    text: boundStoredText(incoming.text),
    interactiveReplyTitle: boundStoredText(incoming.interactiveReplyTitle),
  };
  // Before the idempotency boundary only: the message is not in the inbox.
  const notStored = (stage: InboundPersistStage, code?: string) => {
    if (options.onPersistFailure === 'throw')
      throw new InboundPersistError(stage, code ?? null);
  };
  const mirrorMedia = channel.mirrorInboundMedia;
  const senderPhone = normalizePhone(message.from);
  // Whapi carries the sender's WhatsApp display name on the message
  // itself (`from_name`), so there's no separate contacts array to zip
  // against as there was with Meta. Fall back to the number when the
  // sender has no public display name.
  const contactName = message.fromName || senderPhone;

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    senderPhone,
    contactName
  );
  if (!contactOutcome) return notStored('contact');
  const contactRecord = contactOutcome.contact;

  // Find or create conversation
  // A personal number (migration 191) has a chat of its own per
  // (contact, owner); everything else lands in the company chat.
  const convResult = channel.isPersonal
    ? await findOrCreatePersonalChat(
        supabaseAdmin(),
        accountId,
        contactRecord.id,
        channel
      )
    : await findOrCreateConversation(
        accountId,
        configOwnerUserId,
        contactRecord.id,
        channel.id
      );
  if (!convResult) return notStored('conversation');
  const conversation = convResult.conversation;

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // the reaction short-circuit below — so a conversation first opened by
  // a reaction still fires the event, and a subscriber always sees the
  // thread open before its first message.received.
  // A personal number's thread is private: no webhook ever hears of it.
  if (convResult.created && !channel.isPersonal) {
    await dispatchWebhookEvent(
      supabaseAdmin(),
      accountId,
      'conversation.created',
      {
        conversation_id: conversation.id,
        contact_id: contactRecord.id,
      }
    );
  }

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before parseMessageContent so the media-URL fetch is skipped.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id);
    return;
  }

  // Parse message content based on type
  const parsed = await parseMessageContent(
    message,
    channel,
    mirrorMedia ? { accountId } : null
  );
  const { mediaUrl, mediaType, interactiveReplyId } = parsed;
  const contentText = boundStoredText(parsed.contentText);
  // What the bots, keyword matches and AI checks read (lib/text/linear.ts);
  // the row and the inbox keep the whole text.
  const analysedText = analysisText(contentText ?? message.text);

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null;
  if (message.contextMessageId) {
    replyToInternalId = await lookupInternalIdByWhatsAppId(
      message.contextMessageId,
      conversation.id
    );
    if (!replyToInternalId) {
      // By our ids: one of WhatsApp's can spell out a phone number.
      console.warn(
        '[inbound] reply context parent not found, conversation:',
        conversation.id
      );
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, media_type, template_name, message_id, status,
  //   created_at

  // The messages.content_type CHECK constraint (widened in migration 010
  // for 'interactive' and 050 for 'contacts') allows:
  //   text, image, document, audio, video, location, template,
  //   interactive, contacts
  // The normaliser already narrowed Whapi's much larger type vocabulary
  // down to this set plus `sticker`, which has no column value of its
  // own and maps to the closest allowed one.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text',
    'image',
    'document',
    'audio',
    'video',
    'location',
    'template',
    'interactive',
    'contacts',
  ]);
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image' // stickers are WebP images
      : 'text'; // anything unforeseen

  // Determine whether this is the contact's very first inbound message
  // BEFORE we insert, so the count is accurate. Covers the case where
  // the contact row already exists (manual add / CSV import) but they've
  // never messaged us before — which new_contact_created wouldn't catch.
  // Existence, not a count: `count: 'exact'` walked every customer
  // message in the thread on every inbound, to compare the total to 0.
  const { data: priorCustomerMsg } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer')
    .limit(1);
  const isFirstInboundMessage = (priorCustomerMsg ?? []).length === 0;

  // The message's own time, as stored on its row. Smart insights stamp it
  // as `insight_at`, so a late judgment of an older message never
  // overwrites a newer one's.
  const messageAt = new Date(parseInt(message.timestamp) * 1000).toISOString();
  // Written over an hour ago: its number was down (471). It is filed at the
  // time it was written, and keeps when it came.
  const receivedAt = new Date();
  const late = isLateMessage(messageAt, receivedAt.getTime());

  // Idempotent insert. Meta retries webhook deliveries (a slow ack, a
  // transient 5xx), and each retry replays the exact same message.id. The
  // unique index on (conversation_id, message_id) added in migration 037
  // makes a replay conflict; `ignoreDuplicates` turns that into an ON
  // CONFLICT DO NOTHING, and the `.select()` then returns the inserted row
  // ONLY on a genuine first insert — an empty result means this delivery
  // was a replay. This is the single idempotency boundary that must sit
  // BEFORE the unread bump and all downstream fan-out below (issue #367).
  const store = (cameLate: { received_late_at?: string }) =>
    supabaseAdmin()
      .from('messages')
      .upsert(
        {
          conversation_id: conversation.id,
          sender_type: 'customer',
          content_type: contentType,
          content_text: contentText,
          media_url: mediaUrl,
          // Meta's MIME type for the attachment (migration 039). Was
          // discarded before, which forced the download path to guess an
          // extension from the fetched blob — impossible to do until the
          // bytes had already been fetched successfully.
          media_type: mediaType,
          message_id: message.id,
          status: 'delivered',
          // Which number this came in on (migration 046). Read back by
          // `resolveReplyChannel` so an agent's reply goes out on the
          // same one the customer used.
          provider: channel.provider,
          // The exact number (migration 060) — `provider` stopped naming
          // one once an account could hold two Whapi channels.
          channel_id: channel.id,
          created_at: messageAt,
          ...cameLate,
          reply_to_message_id: replyToInternalId,
          // Only populated for content_type='interactive'. Migration 010 added
          // the column; null for every other content_type so existing inserts
          // behave identically.
          interactive_reply_id: interactiveReplyId,
          // The parsed card(s) on a shared contact (migration 050).
          contact_cards: message.type === 'contacts' ? message.contacts : null,
          // The customer forwarded this from another chat (migration 055).
          is_forwarded: message.forwarded,
        },
        { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
      )
      .select('id');
  let { data: insertedRows, error: msgError } = await store(
    late ? { received_late_at: receivedAt.toISOString() } : {}
  );
  // A database without 471: filed without when it came, rather than not at all.
  if (missingColumn(msgError, ['received_late_at'])) {
    ({ data: insertedRows, error: msgError } = await store({}));
  }

  if (msgError) {
    console.error('Error inserting message:', msgError);
    return notStored('message', msgError.code);
  }

  const recordStop = async (retry: boolean) => {
    result.stopOwed = !(await recordHrStop(supabaseAdmin(), {
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      channelId: channel.id,
      text: analysedText,
      retry,
    }));
  };

  // Replayed delivery: the message already exists, so acknowledge it as a
  // no-op. Returning here is what keeps a retry from double-bumping unread,
  // re-advancing flows, re-firing automations, re-invoking AI handling, and
  // re-dispatching public webhooks (issue #367).
  if (!insertedRows || insertedRows.length === 0) {
    console.info(
      '[webhook] duplicate inbound message ignored (idempotent replay), conversation:',
      conversation.id
    );
    // A durable retry may still owe the STOP stamp (idempotent).
    if (options.retry) await recordStop(true);
    return;
  }
  result.stored = true;

  // A candidate's STOP, before anything reacts to the message and whatever
  // the HR switches say. Never throws; a stamp that did not land fails the
  // event at the end of processMessage, so the durable queue retries it.
  await recordStop(false);

  // A chat no person has touched goes to whoever last called this
  // customer from an extension. human_engaged_at (067) is the test
  // because replying does not assign: an admin working a chat, or one a
  // person released on purpose, has no assignee and must not be taken.
  // After the idempotency boundary like everything side-effecting;
  // ahead of the unread bump and the push, so the bump's realtime event
  // and the push reach the new assignee. Part of the inbox: a sender
  // over the rate limit (fanOut: false) is assigned too. Never throws.
  // A chat on someone's own (personal) number stays theirs: skipped.
  if (
    !channel.isPersonal &&
    !conversation.assigned_agent_id &&
    !conversation.human_engaged_at
  ) {
    await assignChatFromCallHistory(supabaseAdmin(), {
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      contactOwnerId: contactRecord.user_id ?? null,
      phone: senderPhone,
    });
  }

  // Update conversation. The unread bump is done DB-side (migration 037's
  // bump_conversation_on_inbound) rather than as a read-modify-write of the
  // snapshot loaded above: two inbound messages for the same conversation
  // can process concurrently, and computing `snapshot + 1` in the app let
  // both reads see the same value and write the same increment, losing one
  // (issue #369). The RPC increments in a single UPDATE and refreshes the
  // last-message summary in the same statement, unless the chat already
  // holds a newer message (265: this one may be a late retry).
  const { error: convError } = await supabaseAdmin().rpc(
    'bump_conversation_on_inbound',
    {
      p_conversation_id: conversation.id,
      p_last_message_text: contentText || `[${message.type}]`,
      p_message_at: messageAt,
    }
  );

  if (convError) {
    console.error('Error updating conversation:', convError);
  }

  // The thread is on whichever number the customer just wrote to
  // (migration 060) — that decides which allocated members see it and
  // which number the next reply leaves from. Conditional, so the common
  // case (same number as last time) writes nothing. After the
  // idempotency boundary like everything else side-effecting.
  //
  // Not while a person has pinned the chat to a number (migration 061):
  // the customer answering on the number an agent just moved them to
  // must not hand the chat to that number's team and away from the
  // agent who is working it. Nor for a message that came late, when the
  // customer has written on another number since.
  if (
    !conversation.send_channel_id &&
    conversation.channel_id !== channel.id &&
    !(late && (await wroteSince(conversation.id, messageAt)))
  ) {
    const { error: channelError } = await supabaseAdmin()
      .from('conversations')
      .update({ channel_id: channel.id })
      .eq('id', conversation.id)
      // Re-checked in the statement: a person may have pinned the chat
      // (061) since the snapshot above was read.
      .is('send_channel_id', null);
    if (channelError) {
      console.error(
        '[inbound] could not stamp conversation channel:',
        channelError
      );
    }
  }

  // A customer writing again re-opens the thread (issue #409). Kept as a
  // separate conditional statement rather than a `status` field on the
  // update above so the write can be gated on the row's CURRENT status in
  // SQL — see the helper for why that matters.
  await reopenClosedConversation(supabaseAdmin(), conversation);

  // The customer answered: the customer-reply timer of their open cases
  // without a live WhatsApp group stops and a snoozed one wakes (a
  // group's messages never come through here). After the idempotency
  // boundary, so a replay is not a second answer; before the fan-out cut,
  // because a sender over the rate limit (fanOut: false) still answered.
  // Never throws.
  if (!channel.isPersonal) {
    await noteLeadCustomerMessage(supabaseAdmin(), {
      accountId,
      contactId: contactRecord.id,
      messageRowId: insertedRows[0].id,
    });
  }

  // Web push for the people who work this chat (migration 109). Part of
  // the inbox rather than the fan-out, so a sender over the rate limit
  // (fanOut: false) still rings; after the idempotency boundary because
  // push_whatsapp_inbound de-dupes nothing. Fail-open by contract.
  // Never for a personal number or a replayed backlog
  // (shouldPushInbound): both rang staff once per message.
  if (
    shouldPushInbound({
      isPersonalNumber: channel.isPersonal,
      messageTimestamp: message.timestamp,
      nowMs: Date.now(),
    })
  ) {
    await enqueueInboundPush(supabaseAdmin(), insertedRows[0].id);
  }

  // File a document or photo in the customer's documents folder
  // (customer_documents_record, migration 178); a worker copies it to
  // the NAS later. After the idempotency boundary, so a replay files
  // nothing twice; before the fan-out cut, because a sender over the
  // rate limit (fanOut: false) still sent us the file. Kind comes from
  // the normalised type, so a sticker (stored as 'image') is skipped.
  // Never throws.
  //
  // The worker downloads the recorded URL with no credentials, so only a
  // copy in our own bucket is recorded here. When the number opted out
  // of mirroring (039), the mirror failed or the file is over its size
  // cap, `mediaUrl` is our proxy path (a file found by its media id:
  // Meta's always, Whapi's when its message carried no link) or the
  // gateway's link, and a Whapi `/media/` link needs the channel token,
  // so recording it files a document the NAS can never fetch. That case is filed by `fileWithDurableCopy`, which makes its
  // own copy first (the message row keeps the link it has). It can take
  // up to 20 s, so it runs on each exit below, after the inbox and the
  // fan-out, and goes to `later` when the route collects it: awaited
  // inside the same after(), never a floating promise (issue #301).
  const fileDocument = await fileInboundAttachment({
    channel,
    accountId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    messageRowId: insertedRows[0].id,
    message,
    mediaUrl,
    mediaType,
    receivedAt: messageAt,
  });
  const fileDocumentLater = async () => {
    if (!fileDocument) return;
    if (later) later.push(fileDocument());
    else await fileDocument();
  };

  // Lead source (migration 249): the first inbound of a chat opened
  // from a Click-to-WhatsApp ad (Meta's `referral`) records where the
  // contact came from, only while the source is still empty (the SQL
  // setter decides). After the idempotency boundary, so a replay
  // records nothing twice; before the fan-out cut, because it is part
  // of the contact, not a reaction to it. One RPC, handed to `later`
  // when the route collects it so it never holds up the fan-out;
  // awaited inside the same after() either way. Never throws.
  const leadSource = adLeadSourceToCapture({
    referral: message.referral,
    isFirstInbound: isFirstInboundMessage,
    isPersonal: channel.isPersonal,
  });
  if (leadSource) {
    const recordSource = setLeadSourceIfEmpty(supabaseAdmin(), {
      accountId,
      contactId: contactRecord.id,
      capture: leadSource,
    });
    if (later) later.push(recordSource);
    else await recordSource;
  }

  // A STOP reply to a desk reminder digest (migration 234) opts the
  // person out. Only a STOP word reaches the database; never throws.
  if (!channel.isPersonal) {
    await noteDigestStop(
      supabaseAdmin(),
      accountId,
      contactRecord.id,
      // Whole: it tests its own length, and a cut could leave a bare STOP.
      message.text
    );
  }

  // Everything above is the inbox; everything below reacts to it.
  if (options.fanOut === false) {
    await fileDocumentLater();
    return;
  }

  // A person's own number (migration 190) carries no bot: no campaign
  // reply stamp, flows, journeys, automations, AI reply or insights, and
  // no outbound webhook or customer document (the chat is private).
  // TypeSafe's opt-out watch still runs (an opt-out holds whichever
  // number it was written to).
  if (channel.isPersonal) {
    const personalWatch = watchInboundMessage({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      messageId: message.id,
      text: analysedText,
      configOwnerUserId,
    });
    if (later) later.push(personalWatch);
    else await personalWatch;
    // Recruiter agents (migration 202, docs/hr-workflows.md) draft on
    // personal HR chats too: drafts only, a recruiter sends. Never throws.
    // HR lines (migration 213) first: a chat this message opens in
    // Recruitment gets its draft on the same message. A failed auto-open
    // never stops the agents hook.
    const personalHr = autoOpenRecruiterChat({
      conversationId: conversation.id,
      channelId: channel.id,
      text: contentText ?? message.text ?? '',
    })
      .catch(() => null)
      .then(() =>
        handleHrInboundMessage({
          accountId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          messageId: insertedRows[0].id,
          text: analysedText,
        })
      );
    if (later) later.push(personalHr);
    else await personalHr;
    await fileDocumentLater();
    return;
  }

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003). A first reply to a campaign
  // with a follow-up flow is also what starts that flow, below.
  const campaignReply = await flagBroadcastReplyIfAny(
    accountId,
    contactRecord.id,
    conversation.id,
    late ? messageAt : null
  );

  // The first reply to a campaign goes to the next person of the
  // broadcast pool when that switch is on (migration 236). Ahead of the
  // follow-up flow and the bots, so they see the assignee. The call-
  // history pick above ran first and keeps its person. Never throws.
  // Not a candidate's chat, or another department's: who holds a chat may
  // read it.
  //
  // One decision for this message, read when the first of them needs it:
  // no sales answer (flow, journey, automation message step, AI reply),
  // assignment, campaign sorting or smart insight in an HR chat or another
  // department's. Other internal automation steps run.
  const salesChat = salesChatOnce(supabaseAdmin, {
    conversationId: conversation.id,
    inboundChannelId: channel.id,
  });
  // One that reaches us long after it was written is filed, assigned and
  // judged like any other, and a person answers it. A number that was blocked
  // or not linked hands over its whole backlog at once, and as many automatic
  // answers in a minute would get it blocked again.
  const answers = late
    ? withLate(salesChat, 'The message reached the CRM over an hour late.')
    : salesChat;
  if (campaignReply && !(await salesAnswersOff(salesChat))) {
    // A person the campaign names (404) wins over the pool, switch on or
    // off; when they cannot take the chat (left, or no longer staff) the
    // pool still runs, which leaves a held or engaged chat alone.
    const given = await assignBroadcastReplyToNamed(
      accountId,
      conversation,
      campaignReply
    );
    if (!given) await rotateBroadcastReply(accountId, conversation);
  }

  // Campaign reply sorting (migration 148, docs/jev-insights.md): Jev
  // sorts that first reply into a class, stored on the recipient row and
  // seeded into the follow-up flow's vars below. Only when this message
  // is the contact's first customer message since that recipient's send
  // (checked inside): the recipient lookup above picks the most recent
  // UN-replied campaign, which may be an older one the customer never
  // answered. Gated on the account's switch inside; never throws.
  //
  // With a follow-up flow it is awaited ahead of the flow so the flow
  // can branch on it, hence the short budget: a slow judgment costs at
  // most ~1.5 s, then the flow starts without the class. Without one it
  // runs alongside the Flows step and is awaited where the interested
  // tag is applied, still inside after().
  const campaignReplyClassP = campaignReply
    ? classifyCampaignReply({
        accountId,
        recipientId: campaignReply.recipientId,
        broadcastId: campaignReply.broadcastId,
        replyText: analysedText,
        tappedButton: interactiveReplyId ? (contentText ?? null) : null,
        deadlineMs: CAMPAIGN_REPLY_CLASS_DEADLINE_MS,
        inboundMessageId: insertedRows[0].id,
        conversationId: conversation.id,
        salesChat,
      })
    : Promise.resolve(null);
  const followUpReplyClass = campaignReply?.followUpFlowId
    ? await campaignReplyClassP
    : null;

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // A campaign's first reply starts the campaign's follow-up flow
  // (migration 054) ahead of the entry triggers; the runner's `ai`
  // fallback answers off-script messages mid-run on the bot's number,
  // which is why the inbound provider goes along.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  const flowResult = await dispatchInboundToFlows({
    salesChat: answers,
    accountId,
    userId: configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    inboundProvider: channel.provider,
    inboundChannelId: channel.id,
    campaign: campaignReply?.followUpFlowId
      ? {
          broadcastId: campaignReply.broadcastId,
          followUpFlowId: campaignReply.followUpFlowId,
          replyClass: followUpReplyClass,
        }
      : null,
    message: interactiveReplyId
      ? {
          kind: 'interactive_reply',
          reply_id: interactiveReplyId,
          reply_title: contentText ?? '',
          meta_message_id: message.id,
        }
      : {
          kind: 'text',
          text: analysedText,
          meta_message_id: message.id,
        },
    isFirstInboundMessage,
  });
  const flowConsumed = flowResult.consumed;

  // A 1-5 reply to a case rating request (migration 246) is stored as the
  // case's CSAT score. A Flow that consumed the message wins (its menus
  // take typed numbers too); a captured bare rating is consumed like a
  // Flow's, so no journey, content automation or AI reply answers it. One
  // with a comment is stored and still answered (281). Costs
  // nothing unless the text reads as a rating; never throws.
  const csatConsumed =
    !flowConsumed &&
    !interactiveReplyId &&
    (await noteCsatReply(supabaseAdmin(), {
      accountId,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      messageRowId: insertedRows[0].id,
      quotedRowId: replyToInternalId,
      text: contentText ?? message.text,
    }));

  // Journey bot (module 016): the contact's open journey file takes the
  // message — only when no Flow consumed it (a Flow owns the thread
  // while it runs). A journey that handles it suppresses the content
  // automations and the AI reply exactly as a Flow does; relationship
  // triggers still fire. Awaited inside `after()`; never throws.
  const journeyConsumed =
    flowConsumed || csatConsumed
      ? false
      : (
          await dispatchInboundToJourney({
            db: supabaseAdmin(),
            accountId,
            contactId: contactRecord.id,
            conversationId: conversation.id,
            message,
            salesChat: answers,
          }).catch(() => ({ consumed: false }))
        ).consumed;
  const botConsumed = flowConsumed || journeyConsumed || csatConsumed;
  // No dispatch of this message will stand down for a newer one. One whose
  // own AI fallback did has left the row that says so.
  if (botConsumed && flowResult.ai_outcome !== 'superseded') {
    noteTaken(message.id);
  }

  // An `interested` campaign reply tags an untagged chat with the
  // account's chosen main tag (and runs the chat_tag_set automations).
  // After the Flows step on purpose, so a follow-up flow's first
  // message goes out first; a tag a person set always wins. "stop" is
  // not acted on here: the opt-out watch below owns opt-outs. Never
  // throws.
  await tagInterestedReply({
    accountId,
    conversationId: conversation.id,
    replyClass: await campaignReplyClassP,
    salesChat: answers,
  });

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // webhook's 200 OK response to Meta.
  const inboundText = analysedText;
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
    | 'intent_match'
  )[] = [];
  // Content-level triggers are suppressed when a flow (or a journey)
  // consumed the message — see the comment block above. intent_match
  // (meaning triggers) is content-level too, and only for typed text: a
  // tap already says what it means, by id.
  if (!botConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match');
    // Only while the workspace has meaning triggers on: with them off the
    // automation engine is asked exactly what it was asked before.
    if (!interactiveReplyId && (await meaningTriggersOn(accountId)))
      automationTriggers.push('intent_match');
    // Interactive tap → fire the interactive_reply trigger too (only
    // meaningful when a button/list reply actually arrived). Enables
    // automation-only chained menus; when a Flow owns the menu it will
    // have consumed the reply and this is skipped.
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply');
    }
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (contactOutcome.wasCreated)
    automationTriggers.unshift('new_contact_created');
  if (isFirstInboundMessage)
    automationTriggers.unshift('first_inbound_message');
  // Awaited — not fire-and-forget. We're inside the route's `after()`
  // block, which only keeps the function alive for promises it can see, so
  // a detached dispatch can be frozen part-way through: the log row is
  // inserted, then the steps never run. That is issue #301's failure mode
  // recurring one level down, and it's what issue #409 reported as runs
  // logging zero steps. `runAutomationsForTrigger` owns its own try/catch
  // and never throws; the `.catch` is belt-and-braces so one trigger
  // type's failure can't skip the rest of the loop.
  // A keyword_match automation that acted on this message wins: a
  // meaning trigger would otherwise answer the same text a second time.
  let keywordActed = false;
  // And a meaning trigger that answered the customer wins over the AI
  // reply below.
  let meaningActed = false;
  for (const triggerType of automationTriggers) {
    if (triggerType === 'intent_match' && keywordActed) continue;
    const acted = await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      // A message step may answer even an opted-out contact here.
      customerJustWrote: true,
      salesChat: answers,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        // intent_match's memo key, shared with the Flows engine.
        message_id: message.id,
        // Only set on interactive taps; drives the interactive_reply
        // trigger's exact-id match.
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => {
      console.error('[automations] dispatch failed:', err);
      return false;
    });
    if (triggerType === 'keyword_match' && acted) keywordActed = true;
    if (triggerType === 'intent_match' && acted) meaningActed = true;
  }

  // AI auto-reply. Runs for any inbound the deterministic flow runner
  // did NOT consume (flows win over the LLM), and only when the account
  // has enabled it. Awaited inside `after()` (same reason as the webhook
  // dispatch below); `dispatchInboundToAiReply` owns its eligibility
  // gates + try/catch and never throws.
  //
  // A button tap is not excluded here. It used to be, on the assumption
  // that a Flow or an `interactive_reply` automation always owns the
  // buttons — but the most common tap is a *template* quick-reply on a
  // campaign sent with no follow-up Flow, and with nothing else claiming
  // it the customer heard nothing back. The tapped title ("Get a quote")
  // is the customer's message and the bot answers it like typed text;
  // `dispatchInboundToAiReply` still stands down when an active
  // `interactive_reply` automation exists, mirroring the message-level
  // rule, so an automation-driven menu is not double-answered.
  //
  // A run that broke on this message (`failed`, migration 054) hands it
  // back here too, so the customer is not left with a bot that stopped
  // mid-sentence.
  const flowBroke = flowResult.outcome === 'failed';
  if (
    !journeyConsumed &&
    !csatConsumed &&
    (flowBroke || !flowConsumed) &&
    inboundText.trim()
  ) {
    await dispatchInboundToAiReply({
      accountId,
      salesChat,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
      inboundProvider: channel.provider,
      inboundChannelId: channel.id,
      interactiveReply: Boolean(interactiveReplyId),
      interactiveReplyId: interactiveReplyId ?? null,
      inboundMessageId: message.id,
      // A media caption is not in the bot's text context (context.ts
      // keeps text/interactive rows only); the gates still read it.
      inboundText,
      messageAt,
      meaningTriggerActed: meaningActed,
    });
  }

  // A message something else took never reaches the bot, so a question it
  // superseded in the same burst would be nobody's: the bot then flags the
  // chat (lib/ai/stranded.ts), after its burst wait, so `later`. Not when
  // the flow's own AI fallback took it: that has its outcome.
  const consumedBy = journeyConsumed
    ? 'A journey'
    : csatConsumed
      ? 'A case rating'
      : flowConsumed && !flowBroke
        ? 'A flow'
        : null;
  if (
    consumedBy &&
    !flowResult.ai_outcome &&
    inboundText.trim() &&
    (await closesBurst(supabaseAdmin(), accountId, conversation.id, message.id))
  ) {
    const flagged = dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
      inboundProvider: channel.provider,
      inboundChannelId: channel.id,
      inboundMessageId: message.id,
      inboundText,
      consumedBy,
    });
    if (later) later.push(flagged);
    else await flagged;
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: message.id,
    content_type: contentType,
    text: contentText,
  });

  // TypeSafe's watch on conversations the bot did not answer (migration
  // 064): catches an opt-out written to a person, a flow or an
  // automation. Last, and handed to `later` when the route collects it,
  // so it delays nothing the customer, an endpoint or the next message
  // in the delivery waits for. It skips a message the bot's own triage
  // already judged, is off unless the account switched it on, and never
  // throws.
  const watch = watchInboundMessage({
    accountId,
    conversationId: conversation.id,
    contactId: contactRecord.id,
    messageId: message.id,
    text: inboundText,
    configOwnerUserId,
  });
  // Smart insights (docs/jev-insights.md): the customer signals and a
  // chat-tag suggestion. After the watch, so the triage row it logged for
  // this message is there to reuse; display data only, off unless the
  // account switched it on, only in a sales chat, never throws. In Auto
  // mode its tag answer then tags an untagged chat (autoTagFromInsights,
  // never throws), awaited in the same chain so after() keeps it alive.
  const insightsArgs = {
    accountId,
    conversationId: conversation.id,
    contactId: contactRecord.id,
    salesChat,
  };
  const insights = watch
    .then(() =>
      runInboundInsights({
        ...insightsArgs,
        messageId: message.id,
        text: inboundText,
        messageAt,
      })
    )
    .then((outcome) =>
      autoTagFromInsights({ ...insightsArgs, salesChat: answers }, outcome)
    );
  if (later) later.push(insights);
  else await insights;

  // Reminder suggestions (migration 197, docs/jev-insights.md): a customer
  // message that names a later time may get "Add reminder" under it in
  // the inbox. Display data, off unless switched on, never throws; handed
  // to `later` like the insights so after() keeps it alive. messageId is
  // our messages row (the suggestion's FK), not the gateway's message id.
  const reminder = suggestReminderForMessage({
    accountId,
    conversationId: conversation.id,
    messageId: insertedRows[0].id,
    text: inboundText,
    side: 'customer',
    messageAt,
  });
  if (later) later.push(reminder);
  else await reminder;

  // Recruiter agents (migration 202): a candidate's message in the
  // Recruiter HR inbox may get a draft reply for a recruiter to approve.
  // Nothing is sent; off unless switched on; never throws. Handed to
  // `later` like the reminder so after() keeps it alive. HR lines
  // (migration 213) run first, in the same chain, so a Recruitment chat
  // opened by this message gets its draft now; a failed auto-open never
  // stops the agents hook.
  const hrAgents = autoOpenRecruiterChat({
    conversationId: conversation.id,
    channelId: channel.id,
    text: inboundText,
  })
    .catch(() => null)
    .then(() =>
      handleHrInboundMessage({
        accountId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        messageId: insertedRows[0].id,
        text: inboundText,
      })
    );
  if (later) later.push(hrAgents);
  else await hrAgents;

  // The customer document's own copy, if it needs one (see above).
  await fileDocumentLater();
}
/**
 * Turn a normalised inbound message into the columns the `messages`
 * row needs: display text, a durable media URL, the MIME type, and the
 * tapped-option id for interactive replies.
 *
 * ─── Where inbound media comes from under Whapi ───────────────────
 *
 * `registerWebhook` turns Whapi's auto-download on, so an attachment
 * arrives with a `link` already pointing at Whapi's file store. That
 * link is NOT durable — Whapi retains inbound files for roughly 30
 * days, exactly the same expiry problem Meta's media ids had (issue
 * #466), and an attachment that silently becomes "Photo unavailable" a
 * month later is a bad outcome for a CRM whose whole job is history.
 *
 * So the link is a starting point, not a destination: `mirrorInboundMedia`
 * copies the bytes into the account's `chat-media` bucket and we persist
 * that permanent URL instead. When auto-download hasn't populated a link
 * (a channel configured before this CRM registered its webhook), we fall
 * back to resolving the media id through `GET /media/{id}`.
 *
 * The mirror is strictly best-effort — it swallows its own failures and
 * returns null. A webhook that threw would have Whapi redeliver and
 * re-run everything downstream, which is far worse than an attachment
 * that expires.
 */
async function parseMessageContent(
  message: NormalizedInboundMessage,
  channel: WhatsAppChannel,
  // Tenancy + opt-out for the media mirror. Null disables mirroring
  // entirely, which is what the account-level toggle does.
  mirror: { accountId: string } | null
): Promise<{
  contentText: string | null;
  mediaUrl: string | null;
  mediaType: string | null;
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null;
}> {
  // Default shape — each branch overrides only what it cares about.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
  };

  // ---- Non-media types resolve without any network call ----------

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text };

    case 'location': {
      const loc = message.location;
      if (!loc) return empty;
      const locationText = [
        loc.name,
        loc.address,
        `${loc.latitude},${loc.longitude}`,
      ]
        .filter(Boolean)
        .join(' - ');
      return { ...empty, contentText: locationText };
    }

    case 'contacts':
      return { ...empty, contentText: message.text };

    case 'reaction':
      // Never reached in practice — processMessage short-circuits
      // reactions before calling here — but kept total so a future
      // caller can't fall through to the media path with no payload.
      return { ...empty, contentText: message.reaction?.emoji ?? null };

    case 'interactive':
      // The customer tapped a reply button or a list row on a message we
      // sent. Use the human-readable title as contentText so the inbox
      // bubble reads legibly ("Existing customer"), and keep the stable
      // id separately so Flows and the `interactive_reply` automation
      // trigger can route on it.
      return {
        ...empty,
        contentText:
          message.interactiveReplyTitle ??
          message.interactiveReplyId ??
          '[Interactive reply]',
        interactiveReplyId: message.interactiveReplyId,
      };
  }

  // ---- Media types: image / video / audio / document / sticker ----

  const media = message.media;
  if (!media) {
    return { ...empty, contentText: message.text };
  }

  const mediaUrl = await resolveInboundMediaUrl(message, channel, mirror);

  return {
    ...empty,
    // A document with no caption still deserves a legible bubble, so
    // fall back to its filename.
    contentText:
      message.text ?? (message.type === 'document' ? media.filename : null),
    mediaUrl,
    mediaType: media.mimeType,
  };
}

/**
 * File an inbound attachment in the customer's documents folder
 * (migration 178), then offer it to the case desk (230: off until an
 * admin switches desk routing on).
 *
 * Arrival calls it once the message is stored. `inbound-media-retry.ts`
 * calls it when a file the gateway did not have at arrival is fetched
 * later, so a late file is filed by the same rules.
 *
 * A copy in our own bucket is recorded here and now. Any other link is
 * filed by `fileWithDurableCopy`, which makes its own copy first and can
 * take up to 20 s: that work comes back as a function for the caller to
 * await when it suits, and is null when there is nothing more to do.
 * Like its parts, it never throws.
 */
export async function fileInboundAttachment(args: {
  channel: WhatsAppChannel;
  accountId: string;
  contactId: string;
  conversationId: string;
  /** Our `messages.id`. */
  messageRowId: string;
  message: Pick<
    NormalizedInboundMessage,
    'id' | 'type' | 'text' | 'media' | 'timestamp'
  >;
  /** What the message row holds as its `media_url`. */
  mediaUrl: string | null;
  mediaType: string | null;
  /** When the message arrived (ISO). */
  receivedAt: string;
}): Promise<(() => Promise<void>) | null> {
  const { channel, accountId, message, mediaUrl, mediaType } = args;
  const documentKind = customerDocumentKind(message.type);
  const documentRecord = {
    accountId,
    contactId: args.contactId,
    conversationId: args.conversationId,
    messageRowId: args.messageRowId,
    source: 'chat' as const,
    kind: documentKind,
    mime: mediaType,
    originalName: message.media?.filename ?? null,
    caption: message.text,
    receivedAt: args.receivedAt,
  };
  // A recorded document is offered to the case desk (migration 230): off
  // until an admin switches desk routing on, and it never throws.
  const routeToDesk = async (url: string) => {
    await routeDeskDocument(supabaseAdmin(), {
      accountId,
      messageRowId: documentRecord.messageRowId,
      channelId: channel.id,
      mediaUrl: url,
      mime: mediaType,
      originalName: message.media?.filename ?? null,
      caption: message.text,
    });
  };
  // A document sent to a staff member's personal number is not filed: the
  // customer folder is visible to anyone who can see the contact.
  if (channel.isPersonal) return null;
  if (mediaUrl && isOwnStorageUrl(mediaUrl, accountId)) {
    const ref = await recordCustomerDocument(supabaseAdmin(), {
      ...documentRecord,
      mediaUrl,
    });
    if (ref) await routeToDesk(mediaUrl);
    return null;
  }
  if (documentKind && mediaUrl && message.media) {
    const media = message.media;
    return async () => {
      const filed = await fileWithDurableCopy({
        admin: supabaseAdmin(),
        channel: () => channel,
        media: {
          // The link the message row already holds. Our proxy path (Meta,
          // or a Whapi file found by its id) is no link to download: the
          // media id is asked again.
          link: mediaUrl.startsWith('/') ? (media.link ?? null) : mediaUrl,
          id: media.id,
          objectId: media.id ?? message.id,
          mimeType: media.mimeType,
          fileSize: media.fileSize,
          fileName: media.filename,
          messageTimestamp: message.timestamp,
        },
        record: documentRecord,
      });
      if (filed) await routeToDesk(filed.mediaUrl);
    };
  }
  return null;
}

/**
 * Produce the durable URL stored on `messages.media_url`, preferring a
 * copy in our own bucket and degrading gracefully at every step.
 *
 * Returns null only when the bytes are genuinely unreachable — the
 * message still persists, just without an attachment, which is what the
 * inbox renders as a missing-media bubble.
 *
 * Exported for its tests (`inbound-pipeline.media.test.ts`).
 */
export async function resolveInboundMediaUrl(
  // A group message (lib/groups/inbound-media.ts) brings these three only.
  message: Pick<NormalizedInboundMessage, 'id' | 'media' | 'timestamp'>,
  channel: WhatsAppChannel,
  mirror: { accountId: string } | null
): Promise<string | null> {
  const media = message.media;
  if (!media) return null;
  // Stored already, by the reader of missed messages (missed-read.ts).
  if (media.link && isOwnStorageUrl(media.link, channel.accountId)) {
    return media.link;
  }

  let downloadUrl = media.link;
  let mimeType = media.mimeType;
  let fileSize = media.fileSize;

  // No link on the payload — resolve the media id through whichever
  // gateway this arrived on. Whapi auto-downloads so it usually HAS a
  // link; Meta never sends one, so every Cloud API attachment lands
  // here.
  if (!downloadUrl) {
    if (!media.id) return null;
    try {
      const info = await getMediaUrl({ channel, mediaId: media.id });
      downloadUrl = info.url;
      mimeType = mimeType ?? info.mimeType;
      fileSize = fileSize ?? info.fileSize;
    } catch (error) {
      console.error(
        `[inbound] could not resolve media ${mirrorKey(media.id)}:`,
        error instanceof Error ? error.message : error
      );
      return null;
    }
  }

  // OpenWA's media URL is its own endpoint on OPENWA_URL: a loopback
  // address that answers only with the X-API-Key. No browser can load
  // it, so for that gateway the mirror is the ONLY way an attachment
  // becomes viewable. It therefore mirrors even when the account opted
  // out (migration 039 opts out of a copy, and there is no original to
  // fall back on), and a failed mirror stores no link at all rather
  // than one that can only ever 401 or refuse to connect.
  const gatewayLinkViewable = channel.provider !== 'openwa';
  const mirrorTo =
    mirror ?? (gatewayLinkViewable ? null : { accountId: channel.accountId });

  if (mirrorTo) {
    try {
      const mirrored = await mirrorInboundMedia({
        storage: supabaseAdmin().storage,
        accountId: mirrorTo.accountId,
        mediaId: media.id ?? message.id,
        downloadUrl,
        accessToken: channel.accessToken,
        // Download through the channel's own gateway client. The
        // mirror's default guesses the gateway from the URL and sends
        // everything that is not a Meta host to Whapi's client, which
        // fetches a foreign URL anonymously behind the SSRF guard: an
        // OpenWA loopback URL was refused and never mirrored. Whapi and
        // Meta land on the same client as before (Whapi links are on
        // Whapi's host, Meta's on its lookaside host).
        download: ({ downloadUrl: url, maxBytes }) =>
          downloadMedia({ channel, downloadUrl: url, maxBytes }),
        mimeType: mimeType ?? undefined,
        fileSize,
        fileName: media.filename,
        messageTimestamp: message.timestamp,
      });
      if (mirrored) return mirrored;
    } catch (error) {
      // mirrorInboundMedia already swallows its own failures; this is
      // belt-and-braces so an unexpected throw can't lose the message.
      console.error(
        '[inbound] media mirror threw unexpectedly:',
        error instanceof Error ? error.message : error
      );
    }
  }

  // Mirroring off or failed. A file found by its media id alone has a
  // link only its number's token opens: Meta's dies within minutes while
  // the file stays with Meta for weeks, and Whapi's is the gate's own
  // media endpoint (`getMediaUrl`). The bubble gets our proxy, which asks
  // the number again each time. A link Whapi put on the message itself
  // (auto-download, its file store) works as it is and expires in ~30
  // days, which beats an empty bubble now. OpenWA's never works in a
  // browser (above).
  if (gatewayLinkViewable && media.id && !media.link) {
    return `/api/whatsapp/media/${encodeURIComponent(media.id)}`;
  }
  // The link becomes the bubble's href: http(s) only, never
  // `javascript:` or `data:`, whatever the gateway sent (a self-hosted
  // gateway on the LAN links over plain http).
  return gatewayLinkViewable ? httpUrlOrNull(downloadUrl) : null;
}

/** The URL when it is http(s), else null. */
export function httpUrlOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' || u.protocol === 'http:'
      ? u.toString()
      : null;
  } catch {
    return null;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any;

export interface ContactOutcome {
  contact: ContactRow;
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean;
}

/** Wait before the one retry of a failed contact lookup. */
const LOOKUP_RETRY_MS = 300;

/**
 * Shared with the personal history import, which passes
 * `rename: false`: a name from someone's phone book must not rename a
 * contact the company already has. Otherwise a name only fills an empty
 * one or replaces the bare number (`shouldRenameContact`).
 */
export async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string,
  opts: { rename?: boolean } = {}
): Promise<ContactOutcome | null> {
  // Find an existing contact for this account by phone. The shared
  // helper pre-filters in SQL by the last-8-digit suffix (so we don't
  // pull every contact on every inbound message) then applies the
  // strict `phonesMatch` in JS on the small candidate set. The same
  // helper backs the manual contact form and CSV import, so all three
  // paths agree on what "same number" means (issue #212).
  //
  // A failed read throws, and the webhook has already answered 200, so
  // the message would not come again: it is tried once more first.
  const lookup = () => findExistingContact(supabaseAdmin(), accountId, phone);
  const existingContact = await lookup().catch(async (err) => {
    console.error('[inbound] contact lookup failed, retrying:', err);
    await new Promise((resolve) => setTimeout(resolve, LOOKUP_RETRY_MS));
    return lookup();
  });

  if (existingContact) {
    if (
      opts.rename !== false &&
      shouldRenameContact(existingContact, phone, name)
    ) {
      // Never costs the message.
      try {
        const { error } = await supabaseAdmin()
          .from('contacts')
          .update({ name, updated_at: new Date().toISOString() })
          .eq('id', existingContact.id);
        if (error) throw error;
      } catch (err) {
        console.error('[inbound] contact rename failed:', err);
      }
    }
    return { contact: existingContact, wasCreated: false };
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone,
      name: name || phone,
    })
    .select()
    .single();

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and the
    // unique index (migration 022) rejected the duplicate. Re-resolve
    // the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContact(
        supabaseAdmin(),
        accountId,
        phone
      );
      if (raced) return { contact: raced, wasCreated: false };
    }
    console.error('Error creating contact:', createError);
    return null;
  }

  return { contact: newContact, wasCreated: true };
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
  // The number this arrived on (migration 060). Stamped at creation so
  // the thread is visible to that number's people from its very first
  // realtime event — stamped later, the INSERT and first-message events
  // are evaluated against a NULL channel and never reach them.
  channelId: string
) {
  return findOrCreateChat(supabaseAdmin(), accountId, contactId, {
    personalOwnerId: null,
    insert: { user_id: configOwnerUserId, channel_id: channelId },
  });
}

/**
 * The personal chat (migration 191) between `contactId` and the owner
 * of the personal number `channel`: found, or created owned by and
 * assigned to that person, on that number. Shared with the history
 * import, which files old messages the same way. Null when the channel
 * names no owner or a read/write fails (logged).
 */
export async function findOrCreatePersonalChat(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  channel: WhatsAppChannel
) {
  const ownerId = channel.isPersonal ? channel.personalUserId : null;
  if (!ownerId) {
    console.error('[inbound] personal number has no owner:', channel.id);
    return null;
  }
  return findOrCreateChat(db, accountId, contactId, {
    personalOwnerId: ownerId,
    insert: {
      user_id: ownerId,
      assigned_agent_id: ownerId,
      channel_id: channel.id,
      personal_owner_id: ownerId,
    },
  });
}

async function findOrCreateChat(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  opts: {
    // NULL = the company chat; else the personal chat of that owner.
    personalOwnerId: string | null;
    insert: Record<string, string>;
  }
) {
  // Look for an existing conversation in this account, oldest-first.
  //
  // We deliberately do NOT use `.single()` here. `.single()` errors on
  // *both* 0 rows and ≥2 rows, and the old code treated any error as
  // "none found" and inserted a new row. So once two conversations
  // existed for a contact (from a race — Meta retries a delivery, or a
  // batch fans out to concurrent runs), every subsequent inbound
  // message errored on the lookup and created yet another conversation,
  // snowballing into a wall of duplicate chats (issue #363).
  //
  // Ordering oldest-first and taking one row makes the lookup resolve to
  // the same canonical survivor the dedup migration (036) keeps, so any
  // pre-existing duplicates converge instead of compounding.
  //
  // The company chat and each person's personal chat (191) are separate
  // threads, so the lookup names which one it wants.
  const lookup = () => {
    const q = db
      .from('conversations')
      .select('*')
      .eq('account_id', accountId)
      .eq('contact_id', contactId);
    return (
      opts.personalOwnerId
        ? q.eq('personal_owner_id', opts.personalOwnerId)
        : q.is('personal_owner_id', null)
    )
      .order('created_at', { ascending: true })
      .limit(1);
  };
  const { data: existingRows, error: findError } = await lookup();

  if (findError) {
    console.error('Error finding conversation:', findError);
    return null;
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false };
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await db
    .from('conversations')
    .insert({
      account_id: accountId,
      contact_id: contactId,
      ...opts.insert,
    })
    .select()
    .single();

  if (createError) {
    // Lost a race: a concurrent inbound delivery created the
    // conversation between our lookup and insert, and the unique index
    // (migrations 036 and 191) rejected the duplicate. Re-resolve the
    // winning row instead of dropping the message — mirrors
    // findOrCreateContact.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await lookup();
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false };
      }
    }
    console.error('Error creating conversation:', createError);
    return null;
  }

  return { conversation: newConv, created: true };
}
