/**
 * A person's answer to their WhatsApp brief (458): "1", "1 3", "2 and 4"
 * or "all", written from their own number (414) to the workspace's number
 * for automatic messages (443). Anything else written there is left alone,
 * as before: no contact, chat or message.
 *
 * `morning_brief_draft_claim` decides every draft the answer names: the
 * ones to send come back 'sending'; a customer who wrote again, a chat
 * answered since, an opted-out customer or the day's cap are settled there
 * with their reason. Each one to send goes to the customer's company chat
 * as one automated message (company-chat-send.ts), then the person gets
 * one line back: what went and what did not, by number.
 *
 * An answer counts for today's brief only: the claim compares the time it
 * was written with the drafts (a gateway may deliver it hours later), and
 * an answer that quotes a message counts only when that is today's brief.
 * In doubt nothing is sent and the person is asked to answer again.
 *
 * Never logs a phone number, a name or a message. Server-only; `admin` is
 * the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { AS_WRITTEN, sendFromAnyNumber } from '@/lib/staff-alerts/any-number';
import { sendStaffAlert } from '@/lib/staff-alerts/send';
import { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import { loadAutomationNumber, loadChannels } from '@/lib/whatsapp/channels';
import {
  CompanyChatRefusal,
  sendCompanyChatMessage,
  type CompanyChatMessage,
  type CompanyChatSendResult,
} from '@/lib/whatsapp/company-chat-send';
import type { NormalizedInboundMessage } from '@/lib/whatsapp/inbound';
import { phoneVariants } from '@/lib/whatsapp/phone-utils';
import { sendTemplate, sendText } from '@/lib/whatsapp/provider';

/** Which drafts an answer names: all of them, or these numbers. */
export type Approval = { all: true } | { all: false; ns: number[] };

/**
 * Only an answer made of draft numbers (1 to 9) and "and", or "all" /
 * "send all": anything else, a question or a thank-you, is no answer.
 */
export function parseApproval(
  text: string | null | undefined
): Approval | null {
  const t = (text ?? '').trim().toLowerCase();
  if (!t || t.length > 40) return null;
  if (/^(send\s+)?all[.!]?$/.test(t)) return { all: true };
  const words = t
    .replace(/[,;.&+]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && w !== 'and');
  if (words.length === 0 || !words.every((w) => /^[1-9]$/.test(w))) return null;
  return { all: false, ns: [...new Set(words.map(Number))].sort() };
}

interface ClaimedDraft {
  id: string;
  n: number;
  conversation_id: string;
  contact_id: string;
  text: string | null;
  claimed_at: string | null;
  status: 'sending' | 'skipped';
  reason: string | null;
}

const REASON_WORDS: Record<string, string> = {
  customer_wrote_again: 'the customer wrote again, open the chat',
  already_answered: 'already answered',
  opted_out: 'the customer opted out',
  daily_cap: "today's limit is reached",
  awaiting_template: 'outside the 24-hour window',
  number_disconnected: 'the number is disconnected',
  no_access: 'you can no longer open that chat',
};

export const LATE_ANSWER =
  "Your answer came late, so nothing was sent. Please answer today's brief again.";
export const NOT_TODAYS_BRIEF =
  "Nothing was sent. Please answer today's brief with the number of the draft.";

/** When the message was written (unix seconds), or null: unreadable. */
function writtenAt(timestamp: string | null | undefined): string | null {
  const seconds = Number(timestamp);
  if (!timestamp || !Number.isFinite(seconds) || seconds <= 0) return null;
  const at = new Date(seconds * 1000);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/**
 * The gateway writes one message's id with different prefixes
 * ("true_<chat>_<hash>"): the last part names the message.
 */
function sameMessage(a: string, b: string): boolean {
  if (a === b) return true;
  const tail = a.split('_').pop();
  return !!tail && tail === b.split('_').pop();
}

/** Whether the quoted message is this person's brief of today. */
async function quotesTodaysBrief(
  admin: SupabaseClient,
  args: {
    accountId: string;
    userId: string;
    zone: string | null | undefined;
    quotedId: string;
    now: Date;
  }
): Promise<boolean> {
  if (!args.zone) return false;
  try {
    // en-CA writes a date as YYYY-MM-DD.
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: args.zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(args.now);
    const { data, error } = await admin
      .from('staff_alert_sends')
      .select('provider_message_id')
      .eq('account_id', args.accountId)
      .eq('automation', 'morning_brief')
      .eq('user_id', args.userId)
      .eq('local_date', today)
      .maybeSingle();
    const id = (data as { provider_message_id: string | null } | null)
      ?.provider_message_id;
    return !error && !!id && sameMessage(id, args.quotedId);
  } catch {
    return false;
  }
}

/**
 * The answers this process has dealt with. A webhook delivered again finds
 * its drafts settled: the person must not read "no drafts" after "sent".
 */
const RECENT_MAX = 500;
const recentAnswers = new Set<string>();

function remember(key: string): void {
  recentAnswers.add(key);
  if (recentAnswers.size > RECENT_MAX)
    recentAnswers.delete(recentAnswers.values().next().value as string);
}

/** The line the person gets back. */
export function approvalReply(
  results: readonly { n: number; ok: boolean; reason: string | null }[]
): string {
  if (results.length === 0)
    return 'No drafts are waiting for that answer today.';
  const sent = results.filter((r) => r.ok).map((r) => r.n);
  const lines: string[] = [];
  if (sent.length > 0)
    lines.push(
      `Sent ${sent.length === 1 ? 'draft' : 'drafts'} ${sent.join(', ')}.`
    );
  for (const r of results.filter((x) => !x.ok))
    lines.push(
      `Not sent ${r.n}: ${REASON_WORDS[r.reason ?? ''] ?? 'it could not be sent'}.`
    );
  return lines.join('\n');
}

export interface ApproveDeps {
  sendToChat: (
    db: SupabaseClient,
    message: CompanyChatMessage
  ) => Promise<CompanyChatSendResult>;
  reply: (
    db: SupabaseClient,
    accountId: string,
    phone: string,
    text: string,
    key: string
  ) => Promise<void>;
  now: () => Date;
}

async function replyToStaff(
  admin: SupabaseClient,
  accountId: string,
  phone: string,
  text: string,
  key: string
): Promise<void> {
  try {
    await sendFromAnyNumber({
      wanted: 'any',
      channels: await loadChannels(admin, accountId),
      automation: await loadAutomationNumber(admin, accountId),
      send: (req) =>
        sendStaffAlert(
          { admin, sendText, sendTemplate, checkAutoStartAllowed },
          req
        ),
      req: {
        accountId,
        template: null,
        phone,
        messageText: text,
        templateParams: [],
        vars: AS_WRITTEN,
        idempotencyKey: key,
      },
    });
  } catch (err) {
    console.error(
      '[morning-brief] answer not acknowledged',
      err instanceof Error ? err.name : 'error'
    );
  }
}

const defaultDeps: ApproveDeps = {
  sendToChat: sendCompanyChatMessage,
  reply: replyToStaff,
  now: () => new Date(),
};

async function sendDraft(
  admin: SupabaseClient,
  accountId: string,
  d: ClaimedDraft,
  deps: ApproveDeps
): Promise<{
  outcome: 'sent' | 'held' | 'failed' | 'unconfirmed';
  reason: string | null;
}> {
  try {
    const res = await deps.sendToChat(admin, {
      accountId,
      conversationId: d.conversation_id,
      contactId: d.contact_id,
      text: d.text ?? '',
      template: {
        name: null,
        language: null,
        params: ['', ''],
        usable: () => false,
      },
      handOff: async () => null,
      logAs: '[morning-brief] draft',
    });
    switch (res.outcome) {
      case 'sent':
        return { outcome: 'sent', reason: null };
      case 'held':
        return { outcome: 'held', reason: res.reason };
      case 'unconfirmed':
        return { outcome: 'unconfirmed', reason: res.reason };
      case 'lost':
        return { outcome: 'held', reason: 'not_sent' };
      default: {
        const never: never = res;
        throw new Error(`unknown send answer ${String(never)}`);
      }
    }
  } catch (err) {
    if (err instanceof CompanyChatRefusal)
      return { outcome: 'failed', reason: err.code };
    return { outcome: 'unconfirmed', reason: 'error' };
  }
}

/**
 * Called for what arrives on the number for automatic messages, inside
 * the webhook's `after()`. Returns how many drafts went out.
 */
export async function handleBriefAnswers(
  admin: SupabaseClient,
  accountId: string,
  messages: readonly NormalizedInboundMessage[],
  overrides: Partial<ApproveDeps> = {}
): Promise<number> {
  const deps = { ...defaultDeps, ...overrides };
  let sent = 0;
  for (const m of messages) {
    const approval = parseApproval(m.text);
    if (!approval) continue;
    const digits = m.from.replace(/\D/g, '');
    if (!digits) continue;
    const { data: who, error: whoError } = await admin.rpc(
      'morning_brief_member_by_phone',
      { p_account: accountId, p_digits: phoneVariants(digits) }
    );
    if (whoError || !who) continue;
    const { user_id: userId, time_zone: zone } = who as {
      user_id: string;
      time_zone?: string | null;
    };
    const key = `${accountId}:${m.id}`;
    const again = recentAnswers.has(key);
    const answer = (text: string) =>
      deps.reply(
        admin,
        accountId,
        digits,
        text,
        `morning_brief_answer:${m.id}`
      );

    const answeredAt = writtenAt(m.timestamp);
    if (
      !answeredAt ||
      (m.contextMessageId &&
        !(await quotesTodaysBrief(admin, {
          accountId,
          userId,
          zone,
          quotedId: m.contextMessageId,
          now: deps.now(),
        })))
    ) {
      // Silent, as the claim's `off` is, where nobody approves drafts.
      const { data: on } = await admin.rpc('morning_brief_agent_switches', {
        p_account: accountId,
      });
      if (again || !(on as { reply_approve?: boolean } | null)?.reply_approve)
        continue;
      remember(key);
      await answer(NOT_TODAYS_BRIEF);
      continue;
    }

    const { data, error } = await admin.rpc('morning_brief_draft_claim', {
      p_account: accountId,
      p_user: userId,
      p_ns: approval.all ? null : approval.ns,
      p_answered_at: answeredAt,
      p_now: deps.now().toISOString(),
    });
    if (error) {
      console.error('[morning-brief] draft claim failed', error.code ?? '');
      continue;
    }
    const claim = data as {
      off: boolean;
      late?: boolean;
      drafts: ClaimedDraft[];
    };
    if (claim.off) continue;
    if (claim.drafts.length === 0 && again) continue;
    remember(key);
    if (claim.late) {
      await answer(LATE_ANSWER);
      continue;
    }

    const results: { n: number; ok: boolean; reason: string | null }[] = [];
    for (const d of claim.drafts) {
      if (d.status !== 'sending' || !d.claimed_at) {
        results.push({ n: d.n, ok: false, reason: d.reason });
        continue;
      }
      const res = await sendDraft(admin, accountId, d, deps);
      await admin.rpc('morning_brief_draft_finish', {
        p_id: d.id,
        p_claimed_at: d.claimed_at,
        p_outcome: res.outcome,
        p_reason: res.reason,
      });
      const ok = res.outcome === 'sent';
      if (ok) sent += 1;
      results.push({ n: d.n, ok, reason: res.reason });
    }
    await answer(approvalReply(results));
  }
  return sent;
}
