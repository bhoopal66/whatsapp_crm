// GET /api/desk/leave — the caller's own current and future leave
// (migration 347), any live staff: `{ leave }`.
// POST /api/desk/leave — `{ userId, firstDay, lastDay, note? }`
// (YYYY-MM-DD, Asia/Dubai, inclusive) records leave for desk cover
// (migration 232): one's own, or by a team leader and up that of anyone
// they may see (449).
// Leave changes no access. -> `{ id }`.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import {
  CHOOSE_VISIBLE,
  maySee,
  visiblePeople,
} from '@/lib/auth/people-visibility';
import { isoDay } from '@/lib/desk/cover';
import {
  DeskBadRequest,
  deskErrorResponse,
  optionalText,
  readJson,
  requireUuid,
} from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const leave = await new DeskStore(supabaseAdmin()).myLeave(
      ctx.userId,
      ctx.accountId
    );
    return NextResponse.json({ leave });
  } catch (err) {
    return deskErrorResponse(err, 'my leave');
  }
}

export async function POST(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const body = await readJson(request);
    const firstDay = isoDay(body.firstDay);
    const lastDay = isoDay(body.lastDay);
    if (!firstDay || !lastDay)
      throw new DeskBadRequest('days must be YYYY-MM-DD');
    const userId = requireUuid(body.userId, 'userId');
    if (
      userId !== ctx.userId &&
      !maySee(await visiblePeople(ctx.supabase), userId)
    )
      throw new DeskBadRequest(CHOOSE_VISIBLE);
    const id = await new DeskStore(supabaseAdmin()).addLeave(
      ctx.userId,
      ctx.accountId,
      {
        userId,
        firstDay,
        lastDay,
        note: optionalText(body.note, 200, 'note'),
      }
    );
    return NextResponse.json({ id });
  } catch (err) {
    return deskErrorResponse(err, 'leave');
  }
}
