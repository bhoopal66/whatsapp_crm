/**
 * Cases that stay in To submit (438): sends the summaries that are due,
 * run every minute by the automations cron, and an admin's Send now. The
 * loop is case-list-run.ts. Once a summary is out, the chats of the cases
 * it named get a line in their history (442).
 *
 * Never logs a phone number or a message. Server-only; `admin` is the
 * service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  runCaseListSends,
  type CaseListClaim,
  type CaseListRunDeps,
  type CaseListRunResult,
} from './case-list-run';
import type { ToSubmitStep } from './to-submit';
import {
  toSubmitMessages,
  type ToSubmitSummaryCase,
} from './to-submit-message';

export { NOTHING_SENT } from './any-number';

/** What staff_alert_to_submit_claim hands out. */
export interface ToSubmitClaim extends CaseListClaim {
  automation: ToSubmitStep;
  over: number;
}

export type ToSubmitRunDeps = CaseListRunDeps;
export type ToSubmitRunResult = CaseListRunResult;

export function runToSubmitAlerts(
  admin: SupabaseClient,
  /** An admin's Send now, for their workspace; without it, what is due. */
  sendNow: { accountId: string; userId: string } | null = null,
  overrides: Partial<ToSubmitRunDeps> = {}
): Promise<ToSubmitRunResult> {
  return runCaseListSends<ToSubmitClaim>(
    admin,
    {
      claim: {
        fn: 'staff_alert_to_submit_claim',
        args: {
          p_account: sendNow?.accountId ?? null,
          p_requested_by: sendNow?.userId ?? null,
        },
      },
      messages: (claim, run) =>
        toSubmitMessages({
          ...run,
          step: claim.automation,
          over: claim.over,
          fullName: claim.full_name,
          cases: claim.cases,
          text: claim.text,
        }),
      keyPrefix: 'to-submit',
      afterSent: (claim, named) => noteInChats(admin, claim, named),
    },
    overrides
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
