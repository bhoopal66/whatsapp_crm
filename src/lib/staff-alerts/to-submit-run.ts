/**
 * Cases that stay in To submit (438): sends the summaries that are due,
 * run every minute by the automations cron, and an admin's Send now.
 *
 * The SQL hands out one summary at a time, already marked 'sending', and
 * never the same person and step twice a day unless the last try sent
 * nothing. It goes out from whichever company number is available
 * (any-number.ts); after an unclear answer the summary is not repeated.
 *
 * Never logs a phone number or a message. Server-only; `admin` is the
 * service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import { loadChannels, type WhatsAppChannel } from '@/lib/whatsapp/channels';
import { sendTemplate, sendText } from '@/lib/whatsapp/provider';

import { AS_WRITTEN, sendFromAnyNumber } from './any-number';
import { STAFF_ALERT_RUN_BUDGET_MS, STAFF_ALERT_SEND_GAP_MS } from './runner';
import {
  sendStaffAlert,
  staffAlertError,
  type StaffAlertSendOutcome,
  type StaffAlertSendRequest,
} from './send';
import {
  toSubmitLogText,
  toSubmitText,
  type ToSubmitCase,
  type ToSubmitStep,
} from './to-submit';

export { NOTHING_SENT } from './any-number';

/** What staff_alert_to_submit_claim hands out. */
export interface ToSubmitClaim {
  send_id: string;
  account_id: string;
  automation: ToSubmitStep;
  over: number;
  full_name: string | null;
  phone: string;
  cases: ToSubmitCase[];
}

export interface ToSubmitRunDeps {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  loadChannels: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<WhatsAppChannel[]>;
  send: (req: StaffAlertSendRequest) => Promise<StaffAlertSendOutcome>;
  appUrl: string;
}

export interface ToSubmitRunResult {
  sent: number;
  failed: number;
}

function defaultDeps(admin: SupabaseClient): ToSubmitRunDeps {
  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    loadChannels,
    send: (req) =>
      sendStaffAlert(
        { admin, sendText, sendTemplate, checkAutoStartAllowed },
        req
      ),
    appUrl: (process.env.NEXT_PUBLIC_SITE_URL ?? '').replace(/\/+$/, ''),
  };
}

export async function runToSubmitAlerts(
  admin: SupabaseClient,
  /** An admin's Send now, for their workspace; without it, what is due. */
  sendNow: { accountId: string; userId: string } | null = null,
  overrides: Partial<ToSubmitRunDeps> = {}
): Promise<ToSubmitRunResult> {
  const deps = { ...defaultDeps(admin), ...overrides };
  // One moment for the whole run: the claim never hands back a summary
  // this run has tried.
  const startedAt = deps.now();
  const out: ToSubmitRunResult = { sent: 0, failed: 0 };
  const numbers = new Map<string, WhatsAppChannel[]>();

  while (
    deps.now().getTime() - startedAt.getTime() <
    STAFF_ALERT_RUN_BUDGET_MS
  ) {
    const { data, error } = await admin.rpc('staff_alert_to_submit_claim', {
      p_account: sendNow?.accountId ?? null,
      p_requested_by: sendNow?.userId ?? null,
      p_now: startedAt.toISOString(),
    });
    if (error)
      throw new Error(`staff_alert_to_submit_claim failed: ${error.message}`);
    const claim = data as ToSubmitClaim | null;
    if (!claim) break;
    if (out.sent + out.failed > 0) await deps.sleep(STAFF_ALERT_SEND_GAP_MS);

    let outcome: StaffAlertSendOutcome;
    let from = '';
    try {
      let channels = numbers.get(claim.account_id);
      if (!channels) {
        channels = await deps.loadChannels(admin, claim.account_id);
        numbers.set(claim.account_id, channels);
      }
      const res = await sendFromAnyNumber({
        wanted: 'any',
        channels,
        send: deps.send,
        req: {
          accountId: claim.account_id,
          template: null,
          phone: claim.phone,
          messageText: toSubmitText({
            step: claim.automation,
            over: claim.over,
            fullName: claim.full_name,
            cases: claim.cases,
            now: startedAt,
            appUrl: deps.appUrl,
          }),
          templateParams: [],
          vars: AS_WRITTEN,
          idempotencyKey: `to-submit:${claim.send_id}:${startedAt.getTime()}`,
        },
      });
      outcome = res.outcome;
      from = res.from?.name ?? '';
    } catch (err) {
      // No number was asked yet: a send that throws does not land here.
      outcome = {
        outcome: 'failed',
        text: null,
        error: staffAlertError(
          'number_disconnected',
          err instanceof Error ? err.message : String(err),
          claim.phone
        ),
      };
    }
    await finish(admin, claim, outcome, from);
    if (outcome.outcome === 'sent') out.sent += 1;
    else out.failed += 1;
  }
  return out;
}

async function finish(
  admin: SupabaseClient,
  claim: ToSubmitClaim,
  outcome: StaffAlertSendOutcome,
  from: string
): Promise<void> {
  const sent = outcome.outcome === 'sent';
  const { error } = await admin.rpc('staff_alert_finish', {
    p_send_id: claim.send_id,
    p_outcome: sent
      ? 'sent'
      : outcome.outcome === 'skipped'
        ? 'skipped'
        : 'failed',
    p_message_text: sent ? toSubmitLogText(claim.cases, from) : null,
    p_provider_message_id:
      outcome.outcome === 'sent' ? outcome.messageId : null,
    // A gateway that did not answer may have sent it: not "refused".
    p_error:
      outcome.outcome === 'sent'
        ? null
        : outcome.error.replace(/^gateway_unavailable/, 'uncertain'),
    p_retry_at: null,
  });
  if (error)
    console.error(
      '[staff-alerts] could not record send',
      claim.send_id,
      error.message
    );
}
