/**
 * Approved cases that are not funded yet (451): the reminder to the person
 * responsible, every few days, with all their cases. Run every minute by
 * the automations cron; the loop is case-list-run.ts. The bell rang with
 * the claim, so this is only the WhatsApp message, and the chats get no
 * line.
 *
 * Server-only; `admin` is the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  runCaseListSends,
  type CaseListRunDeps,
  type CaseListRunResult,
} from './case-list-run';
import { unfundedStaffMessages } from './unfunded-message';

export function runUnfundedStaff(
  admin: SupabaseClient,
  overrides: Partial<CaseListRunDeps> = {}
): Promise<CaseListRunResult> {
  return runCaseListSends(
    admin,
    {
      claim: { fn: 'staff_alert_unfunded_claim', args: {} },
      messages: (claim, run) =>
        unfundedStaffMessages({
          ...run,
          fullName: claim.full_name,
          cases: claim.cases,
          text: claim.text,
        }),
      keyPrefix: 'unfunded',
    },
    overrides
  );
}
