// GET /api/desk/gate — whether a desk case's packet is built only when
// its Ready check passes (migration 366): `{ gate: { buildRequiresReady,
// updatedAt } }`. Staff. Off by default.
// PUT — `{ on }`, owners and admins (the database decides: NOT_ALLOWED);
// turning it on needs the case file reviewer on (409 REVIEWER_OFF).
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { DeskBadRequest, deskErrorResponse, readJson } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const gate = await new DeskStore(supabaseAdmin()).gate(ctx.accountId);
    return NextResponse.json({ gate });
  } catch (err) {
    return deskErrorResponse(err, 'gate');
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const body = await readJson(request);
    if (typeof body.on !== 'boolean')
      throw new DeskBadRequest('on must be true or false');
    const gate = await new DeskStore(supabaseAdmin()).setGate(
      ctx.userId,
      ctx.accountId,
      body.on
    );
    return NextResponse.json({ gate });
  } catch (err) {
    return deskErrorResponse(err, 'gate save');
  }
}
