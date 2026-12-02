// GET /api/desk/judge/precision — how often Jev's answers matched the
// person's decision over the last 7 days (desk_judge_precision):
// `{ precision: { since, rows: [{ questionId, bankCode, band, decided,
// correct }] } }`. Team leaders and up (the database decides:
// NOT_ALLOWED). The window is the server's clock, never the caller's.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { deskErrorResponse } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const since = new Date(Date.now() - WINDOW_MS);
    const rows = await new DeskStore(supabaseAdmin()).judgePrecision(
      ctx.userId,
      ctx.accountId,
      since
    );
    return NextResponse.json({
      precision: { since: since.toISOString(), rows },
    });
  } catch (err) {
    return deskErrorResponse(err, 'judge precision');
  }
}
