import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadAgentResultsReport } from '@/lib/reports/agent-results-server';

/**
 * GET /api/reports/agent-results?range=30d&tz=
 *   → { report: AgentResultsReport, range: { preset, from, to, tz } }
 *
 * Each person's outcomes in the period (migration 413), activity as
 * context. Owners and admins only; the SQL refuses anyone else as well.
 * The range is computed in the account's zone exactly as the funnel
 * report does. docs/agent-results.md.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const loaded = await loadAgentResultsReport(
      supabase,
      accountId,
      new URL(request.url).searchParams
    );
    if (!loaded.ok) return loaded.response;
    return NextResponse.json(
      { report: loaded.report, range: loaded.range },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
