/**
 * Cases that stay in To submit (438): sends the summaries that are due,
 * run every minute by the automations cron, and an admin's Send now.
 *
 * The SQL hands out one summary at a time, already marked 'sending', and
 * never the same person and step twice a day unless the last try sent
 * nothing. It goes out from the number for automatic messages (443), or
 * without one from whichever company number is available (any-number.ts);
 * after an unclear answer the summary is not repeated.
 * Once it is out, the chats of the cases it named get a line in their
 * history (442).
 *
 * Never logs a phone number or a message. Server-only; `admin` is the
 * service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import {
  loadAutomationNumber,
  loadChannels,
  type AutomationNumber,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import { sendTemplate, sendText } from '@/lib/whatsapp/provider';

import {
  AS_WRITTEN,
  sendFromAnyNumber,
  type AnyNumberResult,
} from './any-number';
import { STAFF_ALERT_RUN_BUDGET_MS, STAFF_ALERT_SEND_GAP_MS } from './runner';
import {
  sendStaffAlert,
  staffAlertError,
  type StaffAlertSendOutcome,
  type StaffAlertSendRequest,
} from './send';
import type { ToSubmitStep } from './to-submit';
import {
  toSubmitLogText,
  toSubmitMessages,
  type ToSubmitSummaryCase,
} from './to-submit-message';

export { NOTHING_SENT } from './any-number';

/** What staff_alert_to_submit_claim hands out. */
export interface ToSubmitClaim {
  send_id: string;
  account_id: string;
  automation: ToSubmitStep;
  over: number;
  full_name: string | null;
  phone: string;
  cases: ToSubmitSummaryCase[];
  /** The workspace's own wording of this step; null: the built-in one. */
  text: string | null;
}

export interface ToSubmitRunDeps {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  loadChannels: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<WhatsAppChannel[]>;
  loadAutomation: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<AutomationNumber | null>;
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
    loadAutomation: loadAutomationNumber,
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
  const numbers = new Map<
    string,
    { channels: WhatsAppChannel[]; automation: AutomationNumber | null }
  >();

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

    let outcome: StaffAlertSendOutcome = {
      outcome: 'failed',
      text: null,
      error: 'number_disconnected',
    };
    let from: AnyNumberResult['from'] = null;
    /** The cases of the messages that went out. */
    const named: ToSubmitSummaryCase[] = [];
    try {
      let loaded = numbers.get(claim.account_id);
      if (!loaded) {
        loaded = {
          automation: await deps.loadAutomation(admin, claim.account_id),
          channels: await deps.loadChannels(admin, claim.account_id),
        };
        numbers.set(claim.account_id, loaded);
      }
      const { channels, automation } = loaded;
      const parts = toSubmitMessages({
        accountId: claim.account_id,
        step: claim.automation,
        over: claim.over,
        fullName: claim.full_name,
        cases: claim.cases,
        now: startedAt,
        appUrl: deps.appUrl,
        text: claim.text,
      });
      for (const [i, part] of parts.entries()) {
        if (i > 0) await deps.sleep(STAFF_ALERT_SEND_GAP_MS);
        const res = await sendFromAnyNumber({
          // A long list goes on from the number that began it.
          wanted: channels.find((c) => c.id === from?.id) ?? 'any',
          channels,
          automation:
            from && from.id !== automation?.channel.id ? null : automation,
          send: deps.send,
          req: {
            accountId: claim.account_id,
            template: null,
            phone: claim.phone,
            messageText: part.text,
            templateParams: [],
            vars: AS_WRITTEN,
            idempotencyKey: `to-submit:${claim.send_id}:${startedAt.getTime()}:${i}`,
          },
        });
        // The first message decides what became of the summary: one that
        // went out is never sent again for the sake of its last cases.
        if (i === 0) outcome = res.outcome;
        if (res.outcome.outcome !== 'sent') break;
        from = res.from;
        named.push(...part.cases);
      }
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
    await finish(admin, claim, outcome, named, from?.name ?? '');
    if (outcome.outcome === 'sent') {
      out.sent += 1;
      await noteInChats(admin, claim, named);
    } else out.failed += 1;
  }
  return out;
}

async function finish(
  admin: SupabaseClient,
  claim: ToSubmitClaim,
  outcome: StaffAlertSendOutcome,
  named: readonly ToSubmitSummaryCase[],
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
    p_message_text: sent
      ? toSubmitLogText(named, from, claim.cases.length - named.length)
      : null,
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

/** The line in each case's chat; the summary is out whether it works or not. */
async function noteInChats(
  admin: SupabaseClient,
  claim: ToSubmitClaim,
  named: readonly ToSubmitSummaryCase[]
): Promise<void> {
  const { error } = await admin.rpc('staff_alert_to_submit_sent', {
    p_send_id: claim.send_id,
    p_cases: named.map(({ id, since }) => ({ id, since })),
  });
  if (error)
    console.error(
      '[staff-alerts] could not note the summary in its chats',
      claim.send_id,
      error.message
    );
}
