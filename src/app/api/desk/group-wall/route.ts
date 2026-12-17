// GET /api/desk/group-wall?ids=a,b,c — per linked group among the ids
// that the caller can see, the bank, its coordinators, today's filings
// and its sorting queue with the queue alert: `{ banks }`, in the order
// asked. Unlinked or hidden groups are left out. Staff (migration 355).
// The database answers the coordinators' names without their ids, so a
// name is passed on only when somebody the caller may see has it (449);
// any other becomes '' (null is nobody).
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { DeskGroupIntakeStore } from '@/lib/desk/group-intake-store';
import {
  DeskBadRequest,
  deskErrorResponse,
  requireUuid,
} from '@/lib/desk/http';
import { WALL_MAX_COLUMNS } from '@/lib/groups/wall';
import { supabaseAdmin } from '@/lib/submission-groups/server';

const hidden = (name: string | null, seen: ReadonlySet<string>) =>
  name === null || seen.has(name) ? name : '';

export async function GET(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const raw = new URL(request.url).searchParams.get('ids') ?? '';
    const ids = [
      ...new Set(
        raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => requireUuid(s, 'ids'))
      ),
    ];
    if (ids.length > WALL_MAX_COLUMNS)
      throw new DeskBadRequest(`At most ${WALL_MAX_COLUMNS} groups`);
    const banks = await new DeskGroupIntakeStore(supabaseAdmin()).wall(
      ctx.userId,
      ctx.accountId,
      ids
    );
    if (banks.length === 0) return NextResponse.json({ banks });
    const names = [
      ...new Set(
        banks.flatMap((b) => [b.primaryName, b.secondName]).filter(Boolean)
      ),
    ];
    const { data, error } = await ctx.supabase
      .from('profiles')
      .select('full_name')
      .eq('account_id', ctx.accountId)
      .in('full_name', names);
    if (error) throw error;
    const seen = new Set((data ?? []).map((p) => String(p.full_name)));
    return NextResponse.json({
      banks: banks.map((b) => ({
        ...b,
        primaryName: hidden(b.primaryName, seen),
        secondName: hidden(b.secondName, seen),
      })),
    });
  } catch (err) {
    return deskErrorResponse(err, 'group wall');
  }
}
