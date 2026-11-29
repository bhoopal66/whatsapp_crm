// GET /api/desk/judge/precision?days=7 — how often Jev's STRONG answers
// matched what people then filed, per question, question version and bank
// (migration 247), and which Strong bands are demoted. Team leaders and
// up (the SQL refuses anyone else with NOT_ALLOWED). Read-only: the
// weekly job in the automations cron is what demotes.
// -> 200 { target, rows: [{ questionId, questionVersion, bankCode,
//          strongTotal, strongCorrect, precision, demoted }] }
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { DeskBadRequest } from '@/lib/desk/http';
import { judgeErrorResponse } from '@/lib/judge/http';
import { JudgeStore } from '@/lib/judge/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const raw = new URL(request.url).searchParams.get('days');
    const days = raw === null ? 7 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 90)
      throw new DeskBadRequest('days must be 1 to 90');
    const report = await new JudgeStore(supabaseAdmin()).precisionReport(
      ctx.userId,
      ctx.accountId,
      days
    );
    return NextResponse.json(report);
  } catch (err) {
    return judgeErrorResponse(err, 'precision');
  }
}
