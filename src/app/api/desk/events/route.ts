// GET /api/desk/events[?limit=5] — the last few intake events the caller
// may see (their own uploads, items waiting in a queue they sort, items
// filed to a case they can read), newest first, at most 20 (migration 249).
// -> 200 `{ events }`.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { deskErrorResponse } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const raw = Number(new URL(request.url).searchParams.get('limit') ?? '5');
    const limit = Number.isInteger(raw) ? Math.min(Math.max(raw, 1), 20) : 5;
    const events = await new DeskStore(supabaseAdmin()).recentEvents(
      ctx.userId,
      ctx.accountId,
      limit
    );
    return NextResponse.json({ events });
  } catch (err) {
    return deskErrorResponse(err, 'events');
  }
}
