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
};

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
    const userId = (who as { user_id: string }).user_id;

    const { data, error } = await admin.rpc('morning_brief_draft_claim', {
      p_account: accountId,
      p_user: userId,
      p_ns: approval.all ? null : approval.ns,
      p_now: deps.now().toISOString(),
    });
    if (error) {
      console.error('[morning-brief] draft claim failed', error.code ?? '');
      continue;
    }
    const claim = data as { off: boolean; drafts: ClaimedDraft[] };
    if (claim.off) continue;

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
    await deps.reply(
      admin,
      accountId,
      digits,
      approvalReply(results),
      `morning_brief_answer:${m.id}`
    );
  }
  return sent;
}
