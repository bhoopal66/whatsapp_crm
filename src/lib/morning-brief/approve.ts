/**
 * A person's answer to their WhatsApp brief (458): "1", "1 3", "2 and 4"
 * or "all", written from their own number (414) to the workspace's number
 * for automatic messages (443). Anything else written there is left alone,
 * as before: no contact, chat or message.
 *
 * `morning_brief_draft_claim` decides a draft the answer names, one at a
 * time and right before its send, so what happened while the one before
 * went out still counts: the one to send comes back 'sending'; a customer
 * who wrote again, a chat answered since, an opted-out customer or the
 * day's cap are settled there with their reason. Each one to send goes to
 * the customer's company chat as one automated message
 * (company-chat-send.ts), then the person gets one answer back: what went,
 * what did not and what may have, by number.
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

import { WA_DRAFTS_MAX } from './agent-drafts';

/** Which drafts an answer names: all of them, or these numbers. */
export type Approval = { all: true } | { all: false; ns: number[] };

/** The numbers a brief's drafts can have, for "all". */
const ALL_NUMBERS = Array.from({ length: WA_DRAFTS_MAX }, (_, i) => i + 1);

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
  no_draft: 'no draft with that number is waiting',
};

export const LATE_ANSWER =
  "Your answer came late, so nothing was sent. Please answer today's brief again.";
export const NOT_TODAYS_BRIEF =
  "Nothing was sent. Please answer today's brief with the number of the draft.";
export const NOT_CHECKED =
  'Your answer could not be checked. Please open the chats.';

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
 * The answers this process has dealt with, or is dealing with: a webhook
 * delivered again is left alone, or the person would read "no drafts"
 * after "sent".
 */
const RECENT_MAX = 500;
const recentAnswers = new Set<string>();

function remember(key: string): void {
  recentAnswers.add(key);
  if (recentAnswers.size > RECENT_MAX)
    recentAnswers.delete(recentAnswers.values().next().value as string);
}

/** What became of one draft the answer named. */
export interface DraftAnswer {
  n: number;
  /** 'unclear': the gateway may have it, so nobody sends it again blindly. */
  outcome: 'sent' | 'unclear' | 'not_sent';
  reason: string | null;
}

/** The lines the person gets back. */
export function approvalReply(results: readonly DraftAnswer[]): string {
  if (results.every((r) => r.reason === 'no_draft'))
    return 'No drafts are waiting for that answer today.';
  const sent = results.filter((r) => r.outcome === 'sent').map((r) => r.n);
  const lines: string[] = [];
  if (sent.length > 0)
    lines.push(
      `Sent ${sent.length === 1 ? 'draft' : 'drafts'} ${sent.join(', ')}.`
    );
  for (const r of results)
    if (r.outcome === 'unclear')
      lines.push(
        `Draft ${r.n} may have been sent. Look at the chat before you send it again.`
      );
    else if (r.outcome === 'not_sent')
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
    if (recentAnswers.has(key)) continue;
    remember(key);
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
      if ((on as { reply_approve?: boolean } | null)?.reply_approve)
        await answer(NOT_TODAYS_BRIEF);
      continue;
    }

    const results: DraftAnswer[] = [];
    let stop: 'off' | 'late' | 'unread' | null = null;
    for (const n of approval.all ? ALL_NUMBERS : approval.ns) {
      const { data, error } = await admin.rpc('morning_brief_draft_claim', {
        p_account: accountId,
        p_user: userId,
        p_ns: [n],
        p_answered_at: answeredAt,
        p_now: deps.now().toISOString(),
      });
      if (error) {
        console.error('[morning-brief] draft claim failed', error.code ?? '');
        stop = 'unread';
        break;
      }
      const claim = data as {
        off: boolean;
        late?: boolean;
        drafts: ClaimedDraft[];
      };
      if (claim.off || claim.late) {
        stop = claim.off ? 'off' : 'late';
        break;
      }
      const d = claim.drafts[0];
      if (!d) {
        // "all" names the numbers a brief may carry, not the ones it did.
        if (!approval.all)
          results.push({ n, outcome: 'not_sent', reason: 'no_draft' });
        continue;
      }
      if (d.status !== 'sending' || !d.claimed_at) {
        results.push({ n, outcome: 'not_sent', reason: d.reason });
        continue;
      }
      const res = await sendDraft(admin, accountId, d, deps);
      const { error: finishError } = await admin.rpc(
        'morning_brief_draft_finish',
        {
          p_id: d.id,
          p_claimed_at: d.claimed_at,
          p_outcome: res.outcome,
          p_reason: res.reason,
        }
      );
      if (finishError)
        console.error(
          '[morning-brief] draft not finished',
          d.id,
          finishError.code ?? ''
        );
      if (res.outcome === 'sent') sent += 1;
      results.push({
        n,
        outcome:
          res.outcome === 'sent'
            ? 'sent'
            : res.outcome === 'unconfirmed'
              ? 'unclear'
              : 'not_sent',
        reason: res.reason,
      });
    }
    if (stop === 'off') continue;
    if (stop === 'late') await answer(LATE_ANSWER);
    else if (stop === 'unread')
      await answer(
        [
          ...(results.length > 0 ? [approvalReply(results)] : []),
          NOT_CHECKED,
        ].join('\n')
      );
    else await answer(approvalReply(results));
  }
  return sent;
}
