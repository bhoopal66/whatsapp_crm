/**
 * Holding replies (458, bhoopal 2026-12-18). When a workspace switches them
 * on, a customer waiting the workspace's time (an hour by default) between
 * 08:00 and 20:00 gets one short message on the chat's own company number:
 * once per wait, never on a personal chat or to an opted-out customer, not
 * past the shared daily cap of automatic messages, within the workspace's
 * own daily limit. `morning_brief_holding_claim` decides all of that.
 *
 * It is not an answer: `morning_brief_holding_finish` puts the chat's
 * waiting time back, so the brief, the noon alert and the escalation still
 * see the customer waiting.
 *
 * Never logs a phone number, a name or a message. Server-only; `admin` is
 * the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { STAFF_ALERT_RUN_BUDGET_MS } from '@/lib/staff-alerts/runner';
import {
  CompanyChatRefusal,
  sendCompanyChatMessage,
  type CompanyChatMessage,
  type CompanyChatSendResult,
} from '@/lib/whatsapp/company-chat-send';

/** The words when the workspace kept none of its own. */
export const HOLDING_TEXT_DEFAULT =
  'Thank you for your message. We have received it and will get back to you shortly.';

/** Near-identical messages back to back get a linked number restricted. */
export const HOLDING_SEND_GAP_MS = 5_000;

interface HoldingClaim {
  id: string;
  account_id: string;
  conversation_id: string;
  contact_id: string;
  claimed_at: string;
  text: string | null;
}

export interface HoldingDeps {
  sendToChat: (
    db: SupabaseClient,
    message: CompanyChatMessage
  ) => Promise<CompanyChatSendResult>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: HoldingDeps = {
  sendToChat: sendCompanyChatMessage,
  now: () => new Date(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

export async function runHoldingReplies(
  admin: SupabaseClient,
  overrides: Partial<HoldingDeps> = {}
): Promise<{ sent: number; failed: number }> {
  const deps = { ...defaultDeps, ...overrides };
  const started = deps.now().getTime();
  const out = { sent: 0, failed: 0 };
  while (deps.now().getTime() - started < STAFF_ALERT_RUN_BUDGET_MS) {
    const { data, error } = await admin.rpc('morning_brief_holding_claim', {
      p_now: deps.now().toISOString(),
    });
    if (error) throw new Error(`holding claim failed: ${error.code ?? ''}`);
    const claim = data as HoldingClaim | null;
    if (!claim) break;
    if (out.sent + out.failed > 0) await deps.sleep(HOLDING_SEND_GAP_MS);

    let outcome: 'sent' | 'held' | 'failed' | 'unconfirmed' = 'failed';
    let reason: string | null = null;
    try {
      const res = await deps.sendToChat(admin, {
        accountId: claim.account_id,
        conversationId: claim.conversation_id,
        contactId: claim.contact_id,
        text: claim.text?.trim() || HOLDING_TEXT_DEFAULT,
        // The customer wrote within the day: a Meta number's window is open.
        template: {
          name: null,
          language: null,
          params: ['', ''],
          usable: () => false,
        },
        handOff: async () => null,
        logAs: '[morning-brief] holding',
      });
      switch (res.outcome) {
        case 'sent':
          outcome = 'sent';
          break;
        case 'held':
          outcome = 'held';
          reason = res.reason;
          break;
        case 'unconfirmed':
          outcome = 'unconfirmed';
          reason = res.reason;
          break;
        case 'lost':
          outcome = 'held';
          reason = 'not_sent';
          break;
        default: {
          const never: never = res;
          throw new Error(`unknown send answer ${String(never)}`);
        }
      }
    } catch (err) {
      if (err instanceof CompanyChatRefusal) {
        outcome = 'failed';
        reason = err.code;
      } else {
        // It may have gone out: never sent again for this wait.
        outcome = 'unconfirmed';
        reason = 'error';
      }
    }
    const { error: finishError } = await admin.rpc(
      'morning_brief_holding_finish',
      {
        p_id: claim.id,
        p_claimed_at: claim.claimed_at,
        p_outcome: outcome,
        p_reason: reason,
      }
    );
    if (finishError)
      console.error(
        '[morning-brief] holding not finished',
        claim.id,
        finishError.code ?? ''
      );
    if (outcome === 'sent') out.sent += 1;
    else out.failed += 1;
  }
  return out;
}
