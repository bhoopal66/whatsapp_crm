// GET /api/desk/judge — Jev on desk uploads (migration 350): `{ settings:
// { enabled, strongTarget, banks: [{ bankCode, mode }], thresholds } }`.
// Staff. Off by default.
// PUT — `{ enabled, strongTarget }`, owners and admins (the database
// decides: NOT_ALLOWED). strongTarget is the precision a Strong band must
// keep, 0.5 to 1 (default 0.98).
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { DeskBadRequest, deskErrorResponse, readJson } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const settings = await new DeskStore(supabaseAdmin()).judgeSettings(
      ctx.userId,
      ctx.accountId
    );
    return NextResponse.json({ settings });
  } catch (err) {
    return deskErrorResponse(err, 'judge settings');
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const body = await readJson(request);
    if (typeof body.enabled !== 'boolean')
      throw new DeskBadRequest('enabled must be true or false');
    const target = body.strongTarget;
    if (
      typeof target !== 'number' ||
      !Number.isFinite(target) ||
      target < 0.5 ||
      target > 1
    )
      throw new DeskBadRequest('strongTarget must be 0.5 to 1');
    const settings = await new DeskStore(supabaseAdmin()).setJudge(
      ctx.userId,
      ctx.accountId,
      body.enabled,
      target
    );
    return NextResponse.json({ settings });
  } catch (err) {
    return deskErrorResponse(err, 'judge settings save');
  }
}
