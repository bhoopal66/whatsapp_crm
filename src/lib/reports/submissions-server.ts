// ============================================================
// The Submissions report's server half (route files may export only
// handlers). Owners and admins only: the route calls
// requireRole('admin') first, and submission_dashboard (444) refuses
// anyone else with HINT NOT_ALLOWED. The period is the shared report
// period (resolveReportPeriod: the account's zone, as Team activity).
// ============================================================

import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { reportHint, resolveReportPeriod } from '@/lib/reports/http';
import {
  SUBMISSIONS_NOT_MIGRATED_MESSAGE,
  parseStuckDays,
  parseSubmissionReport,
  type SubmissionReport,
} from '@/lib/reports/submissions';
import { isMissingFunction } from '@/lib/team-activity/db-errors';
import type { RangePreset } from '@/lib/team-activity/range';

export type SubmissionsLoad =
  | {
      ok: true;
      report: SubmissionReport;
      range: { preset: RangePreset; from: string; to: string; tz: string };
    }
  | { ok: false; response: NextResponse };

const fail = (error: string, status: number): SubmissionsLoad => ({
  ok: false,
  response: NextResponse.json({ error }, { status }),
});

/** Validate the query, compute the period and run submission_dashboard. */
export async function loadSubmissionReport(
  supabase: SupabaseClient,
  accountId: string,
  params: URLSearchParams
): Promise<SubmissionsLoad> {
  const stuckDays = parseStuckDays(params.get('stuck'));
  if (stuckDays === null) return fail('Unknown stuck threshold', 400);
  const period = await resolveReportPeriod(supabase, accountId, params);
  if (period instanceof NextResponse) return { ok: false, response: period };

  const { data, error } = await supabase.rpc('submission_dashboard', {
    p_from: period.from.toISOString(),
    p_to: period.to.toISOString(),
    p_tz: period.tz,
    p_stuck_days: stuckDays,
  });
  if (error) {
    if (isMissingFunction(error)) {
      return fail(SUBMISSIONS_NOT_MIGRATED_MESSAGE, 503);
    }
    const hint = reportHint(error);
    if (hint === 'NOT_ALLOWED') return fail('Owners and admins only', 403);
    if (hint === 'BAD_RANGE') return fail('The period is not valid', 400);
    console.error('[submissions] report failed:', error.message);
    return fail('Failed to load the submissions report', 500);
  }
  return {
    ok: true,
    report: parseSubmissionReport(data),
    range: {
      preset: period.preset,
      from: period.from.toISOString(),
      to: period.to.toISOString(),
      tz: period.tz,
    },
  };
}
