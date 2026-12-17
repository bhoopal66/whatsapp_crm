// GET /api/desk/cover — per bank with holders: its primary and second
// coordinator, who covers today (primary, else second, else the lead),
// and each holder's leave (migration 232): `{ banks }`. Team leaders and up.
// A holder the caller may not see (449) comes with an empty name.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { maySee, visiblePeople } from '@/lib/auth/people-visibility';
import { deskErrorResponse } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const [banks, visible] = await Promise.all([
      new DeskStore(supabaseAdmin()).coverList(ctx.userId, ctx.accountId),
      visiblePeople(ctx.supabase),
    ]);
    return NextResponse.json({
      banks: banks.map((b) => ({
        ...b,
        holders: b.holders.map((h) =>
          maySee(visible, h.userId) ? h : { ...h, name: '' }
        ),
      })),
    });
  } catch (err) {
    return deskErrorResponse(err, 'cover');
  }
}
