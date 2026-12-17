// GET /api/desk/overview — per bank: holders, uploads waiting, the
// oldest's age and an alert (no_coordinator > lead (4 h) > second (2 h)
// > none), plus the no-bank queue (migration 220); beside them, from
// 366, its primary and second coordinator, files waiting for checks and
// cases ready to build (`extra`, null before 366), and the status the
// screen shows (`no_second` when the alert is none and the bank has no
// second coordinator). Team leaders and up; else 403. A coordinator the
// caller may not see (449) comes with an empty name; null is nobody.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { shownName, visiblePeople } from '@/lib/auth/people-visibility';
import { deskErrorResponse } from '@/lib/desk/http';
import { mergeOverview } from '@/lib/desk/ready';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const store = new DeskStore(supabaseAdmin());
    // 220's call first: it refuses everyone below team leader.
    const rows = await store.overview(ctx.userId, ctx.accountId);
    const extra = await store.overviewExtra(ctx.userId, ctx.accountId);
    const visible = await visiblePeople(ctx.supabase);
    const named =
      extra?.map((e) => ({
        ...e,
        primaryName: shownName(visible, e.primaryId, e.primaryName),
        secondName: shownName(visible, e.secondId, e.secondName),
      })) ?? null;
    return NextResponse.json({ banks: mergeOverview(rows, named) });
  } catch (err) {
    return deskErrorResponse(err, 'overview');
  }
}
