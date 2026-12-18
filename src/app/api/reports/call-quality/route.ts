import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadCallQualityReport } from '@/lib/reports/call-quality-server';

/**
 * GET /api/reports/call-quality?range=30d&tz=
 *   → { report: CallQualityReport, range: { preset, from, to, tz } }
 *
 * Each person's call quality in the period, from the saved call
 * analyses (migration 459): scores and mood only, never what was said.
 * Owners and admins only; the SQL refuses anyone else as well.
 * docs/call-quality-report.md.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const loaded = await loadCallQualityReport(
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
