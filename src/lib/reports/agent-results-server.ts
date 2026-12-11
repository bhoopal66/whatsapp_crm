// ============================================================
// The Agent results report's server half, shared by
// GET /api/reports/agent-results and its CSV export (route files may
// export only handlers). Owners and admins only: the routes call
// requireRole('admin') first, and agent_results_report (413) refuses
// anyone else with HINT NOT_ALLOWED. The period is the shared report
// period (resolveReportPeriod: the account's zone, as Team activity).
// ============================================================

import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  parseAgentResultsReport,
  type AgentResultsReport,
} from '@/lib/reports/agent-results';
import { reportHint, resolveReportPeriod } from '@/lib/reports/http';
import { isMissingFunction } from '@/lib/team-activity/db-errors';
import type { RangePreset } from '@/lib/team-activity/range';

export const AGENT_RESULTS_NOT_MIGRATED_MESSAGE =
  'The agent results report needs database migration 413.';

export type AgentResultsLoad =
  | {
      ok: true;
      report: AgentResultsReport;
      range: { preset: RangePreset; from: string; to: string; tz: string };
    }
  | { ok: false; response: NextResponse };

const fail = (error: string, status: number): AgentResultsLoad => ({
  ok: false,
  response: NextResponse.json({ error }, { status }),
});

/** Validate the query, compute the period and run agent_results_report. */
export async function loadAgentResultsReport(
  supabase: SupabaseClient,
  accountId: string,
  params: URLSearchParams
): Promise<AgentResultsLoad> {
  const period = await resolveReportPeriod(supabase, accountId, params);
  if (period instanceof NextResponse) return { ok: false, response: period };

  const { data, error } = await supabase.rpc('agent_results_report', {
    p_from: period.from.toISOString(),
    p_to: period.to.toISOString(),
    p_tz: period.tz,
  });
  if (error) {
    if (isMissingFunction(error)) {
      return fail(AGENT_RESULTS_NOT_MIGRATED_MESSAGE, 503);
    }
    const hint = reportHint(error);
    if (hint === 'NOT_ALLOWED') return fail('Owners and admins only', 403);
    if (hint === 'BAD_RANGE') return fail('The period is not valid', 400);
    console.error('[agent-results] report failed:', error.message);
    return fail('Failed to load the agent results report', 500);
  }
  return {
    ok: true,
    report: parseAgentResultsReport(data),
    range: {
      preset: period.preset,
      from: period.from.toISOString(),
      to: period.to.toISOString(),
      tz: period.tz,
    },
  };
}
