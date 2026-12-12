// POST /api/withdrawals/checks/[checkId] — on a daily follow-up check
// (migration 427):
//   { action: 'abroad', returnOn: 'YYYY-MM-DD' }  RO / team leader / admin
//   { action: 'verify', verified: boolean, note? } team leader / admin, after listening to the call
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { badRequest, readJsonObject } from '@/lib/cases/http';
import { supabaseAdmin } from '@/lib/submission-groups/server';
import {
  assertInAccount,
  check,
  withdrawalErrorResponse,
} from '@/lib/withdrawals/http';

type Params = { params: Promise<{ checkId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const id = (await params).checkId;
    const admin = supabaseAdmin();
    await assertInAccount(admin, 'check', id, ctx.accountId);
    const body = await readJsonObject(request);
    if (body?.action === 'abroad') {
      const day = typeof body.returnOn === 'string' ? body.returnOn : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
        throw badRequest('returnOn must be YYYY-MM-DD');
      const { error } = await admin.rpc('case_followup_report_abroad', {
        p_actor: ctx.userId,
        p_check: id,
        p_return_on: day,
      });
      check('case_followup_report_abroad', error);
      return NextResponse.json({ ok: true });
    }
    if (body?.action === 'verify') {
      if (typeof body.verified !== 'boolean')
        throw badRequest('verified must be true or false');
      const { error } = await admin.rpc('case_followup_verify_call', {
        p_actor: ctx.userId,
        p_check: id,
        p_verified: body.verified,
        p_note: typeof body.note === 'string' ? body.note : null,
      });
      check('case_followup_verify_call', error);
      return NextResponse.json({ ok: true });
    }
    throw badRequest('action must be abroad or verify');
  } catch (err) {
    return withdrawalErrorResponse(err, 'follow-up check');
  }
}
