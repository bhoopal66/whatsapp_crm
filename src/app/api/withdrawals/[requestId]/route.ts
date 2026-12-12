// POST /api/withdrawals/[requestId] — a decision on a withdrawal request
// (migration 427):
//   { action: 'decide', approve: boolean, note? }  team leader / admin
//   { action: 'submit' }                           coordinator / admin; Compass then records it
//   { action: 'cancel' }                           the asker / admin
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { badRequest, readJsonObject } from '@/lib/cases/http';
import { supabaseAdmin } from '@/lib/submission-groups/server';
import {
  assertInAccount,
  check,
  withdrawalErrorResponse,
} from '@/lib/withdrawals/http';

type Params = { params: Promise<{ requestId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const id = (await params).requestId;
    const admin = supabaseAdmin();
    await assertInAccount(admin, 'request', id, ctx.accountId);
    const body = await readJsonObject(request);
    const action = body?.action;
    if (action === 'decide') {
      if (typeof body?.approve !== 'boolean')
        throw badRequest('approve must be true or false');
      const { data, error } = await admin.rpc('case_withdrawal_decide', {
        p_actor: ctx.userId,
        p_request: id,
        p_approve: body.approve,
        p_note: typeof body.note === 'string' ? body.note : null,
      });
      check('case_withdrawal_decide', error);
      return NextResponse.json({ state: data });
    }
    if (action === 'submit' || action === 'cancel') {
      const fn =
        action === 'submit'
          ? 'case_withdrawal_submit'
          : 'case_withdrawal_cancel';
      const { error } = await admin.rpc(fn, {
        p_actor: ctx.userId,
        p_request: id,
      });
      check(fn, error);
      return NextResponse.json({
        state: action === 'submit' ? 'submitted' : 'cancelled',
      });
    }
    throw badRequest('action must be decide, submit or cancel');
  } catch (err) {
    return withdrawalErrorResponse(err, 'withdrawal action');
  }
}
