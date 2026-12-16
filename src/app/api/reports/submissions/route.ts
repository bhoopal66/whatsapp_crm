import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadSubmissionReport } from '@/lib/reports/submissions-server';

/**
 * GET /api/reports/submissions?range=30d&stuck=7&tz=
 *   → { report: SubmissionReport, range: { preset, from, to, tz } }
 *
 * The Submissions report (migration 445). Owners and admins only; the
 * SQL refuses anyone else as well. docs/submission-dashboard.md.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const loaded = await loadSubmissionReport(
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
