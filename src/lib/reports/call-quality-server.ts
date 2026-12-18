// ============================================================
// The Call quality report's server half, shared by
// GET /api/reports/call-quality and its CSV export (route files may
// export only handlers). Owners and admins only: the routes call
// requireRole('admin') first, and call_quality_report (459) refuses
// anyone else with HINT NOT_ALLOWED. The period is the shared report
// period (resolveReportPeriod: the account's zone, as Team activity).
// ============================================================

import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  parseCallQualityReport,
  type CallQualityReport,
} from '@/lib/reports/call-quality';
import { reportHint, resolveReportPeriod } from '@/lib/reports/http';
import { isMissingFunction } from '@/lib/team-activity/db-errors';
import type { RangePreset } from '@/lib/team-activity/range';

export const CALL_QUALITY_NOT_MIGRATED_MESSAGE =
  'The call quality report needs database migration 459.';

export type CallQualityLoad =
  | {
      ok: true;
      report: CallQualityReport;
      range: { preset: RangePreset; from: string; to: string; tz: string };
    }
  | { ok: false; response: NextResponse };

const fail = (error: string, status: number): CallQualityLoad => ({
  ok: false,
  response: NextResponse.json({ error }, { status }),
});

/** Validate the query, compute the period and run call_quality_report. */
export async function loadCallQualityReport(
  supabase: SupabaseClient,
  accountId: string,
  params: URLSearchParams
): Promise<CallQualityLoad> {
  const period = await resolveReportPeriod(supabase, accountId, params);
  if (period instanceof NextResponse) return { ok: false, response: period };

  const { data, error } = await supabase.rpc('call_quality_report', {
    p_from: period.from.toISOString(),
    p_to: period.to.toISOString(),
    p_tz: period.tz,
  });
  if (error) {
    if (isMissingFunction(error)) {
      return fail(CALL_QUALITY_NOT_MIGRATED_MESSAGE, 503);
    }
    const hint = reportHint(error);
    if (hint === 'NOT_ALLOWED') return fail('Owners and admins only', 403);
    if (hint === 'BAD_RANGE') return fail('The period is not valid', 400);
    console.error('[call-quality] report failed:', error.message);
    return fail('Failed to load the call quality report', 500);
  }
  return {
    ok: true,
    report: parseCallQualityReport(data),
    range: {
      preset: period.preset,
      from: period.from.toISOString(),
      to: period.to.toISOString(),
      tz: period.tz,
    },
  };
}
