// ============================================================
// GET /api/pbx/calls/matrix — the call report's tables (module 015,
// migration 340): every person, hour by hour or day by day.
//   ?view=day|week|month|custom&date=YYYY-MM-DD
//    &from=YYYY-MM-DD&to=YYYY-MM-DD&tz=
//   → CallMatrix (lib/pbx/call-matrix)
//
// Viewer and up (a bank guest never: requireRole ranks them below
// viewer). The period is computed here, in the account's zone, as GET
// /api/pbx/calls/stats does (callMatrixRange). pbx_call_matrix decides
// whose calls the caller gets: owners, admins and call reviewers the
// workspace, a team leader their teams plus themselves, everyone else
// their own. SQL's 22023 (a zone or period it refuses) is a 400.
//
// The answer also carries `workTimes` (migration 397,
// pbx_call_work_times: each person's first and last call per day, internal
// calls too, same scope) and `workTimesError` ('migration' before 397 is
// applied, 'failed' otherwise) when there are none.
// ============================================================

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { fail } from '@/lib/pbx/calls';
import { callMatrixRange, isCallMatrixView } from '@/lib/pbx/call-matrix-range';
import { parseCallMatrix } from '@/lib/pbx/call-matrix-parse';
import { CALL_REPORT_MAX_DAYS, reportTimeZone } from '@/lib/pbx/call-report';
import {
  parseCallWorkTimes,
  type CallWorkTimes,
  type CallWorkTimesError,
} from '@/lib/pbx/call-work-times';
import { isMissingFunction } from '@/lib/team-activity/db-errors';

const PROBLEMS = {
  date: 'A date must be a real day, as YYYY-MM-DD',
  missing: 'A custom period needs from and to dates (YYYY-MM-DD)',
  order: 'The period ends before it starts',
  span: `A custom period spans at most ${CALL_REPORT_MAX_DAYS} days`,
} as const;

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const params = new URL(request.url).searchParams;
    const view = params.get('view') ?? 'day';
    if (!isCallMatrixView(view)) return fail('Unknown view');

    // The zone is presentation: a failed read falls back to the viewer's.
    const zone = await ctx.supabase.rpc('team_activity_limits', {
      p_account: ctx.accountId,
    });
    if (zone.error)
      console.error('[pbx] call matrix zone:', zone.error.message);
    const saved = Array.isArray(zone.data)
      ? (zone.data[0] as { timezone?: unknown } | undefined)?.timezone
      : null;
    const timeZone = reportTimeZone(saved, params.get('tz'));

    const period = callMatrixRange(view, new Date(), timeZone, {
      date: params.get('date'),
      from: params.get('from'),
      to: params.get('to'),
    });
    if (!period.ok) return fail(PROBLEMS[period.problem]);
    const { range } = period;

    // The first and last calls (397) are read beside the matrix, for the
    // same period and zone. They never fail the report: without them the
    // section says why and the rest shows as before.
    const [{ data, error }, times] = await Promise.all([
      ctx.supabase.rpc('pbx_call_matrix', {
        p_from: range.from,
        p_to: range.to,
        p_tz: timeZone,
        p_bucket: range.bucket,
        p_prev_from: range.previousFrom,
        p_prev_to: range.previousTo,
      }),
      ctx.supabase.rpc('pbx_call_work_times', {
        p_from: range.from,
        p_to: range.to,
        p_tz: timeZone,
      }),
    ]);
    if (error) {
      if (error.code === '42501')
        return fail('You cannot view these calls', 403);
      // An unknown zone or a refused period: the request, not the server.
      if (error.code === '22023') return fail(error.message);
      if (isMissingFunction(error))
        return fail('The call report needs database migration 340.', 503);
      console.error('[pbx] call matrix failed:', error.message);
      return fail('Failed to load the call report', 500);
    }
    const matrix = parseCallMatrix(data, range);
    if (!matrix) {
      console.error('[pbx] call matrix: not an object');
      return fail('Failed to load the call report', 500);
    }
    let workTimes: CallWorkTimes | null = null;
    let workTimesError: CallWorkTimesError | null = null;
    if (times.error) {
      workTimesError = isMissingFunction(times.error) ? 'migration' : 'failed';
      if (workTimesError === 'failed')
        console.error('[pbx] call work times failed:', times.error.message);
    } else {
      workTimes = parseCallWorkTimes(times.data);
      if (!workTimes) {
        workTimesError = 'failed';
        console.error('[pbx] call work times: not an object');
      }
    }
    return NextResponse.json(
      { ...matrix, workTimes, workTimesError },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
