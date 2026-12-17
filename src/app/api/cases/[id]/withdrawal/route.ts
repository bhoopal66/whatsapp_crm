// GET  /api/cases/[id]/withdrawal — the case's latest withdrawal request,
//      its questions and recent follow-up checks (migration 429). Readers.
//      Somebody asked whom the caller may not see (449) has an empty name.
// POST /api/cases/[id]/withdrawal { reason } — the coordinator (or an
//      admin) asks to withdraw; the agents take it from there.
// TENANCY: loadCaseForCaller before any service-role call.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { shownName, visiblePeople } from '@/lib/auth/people-visibility';
import { loadCaseForCaller, readJsonObject } from '@/lib/cases/http';
import { caseStore } from '@/lib/cases/server';
import { supabaseAdmin } from '@/lib/submission-groups/server';
import { check, withdrawalErrorResponse } from '@/lib/withdrawals/http';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { case: c } = await loadCaseForCaller(
      ctx,
      (await params).id,
      caseStore()
    );
    const { data, error } = await supabaseAdmin().rpc('case_withdrawal_get', {
      p_actor: ctx.userId,
      p_case: c.id,
    });
    check('case_withdrawal_get', error);
    const visible = await visiblePeople(ctx.supabase);
    const state = data as {
      questions: { asked_user: string | null; asked_name: string | null }[];
    };
    return NextResponse.json({
      ...state,
      questions: state.questions.map((q) => ({
        ...q,
        asked_name: shownName(visible, q.asked_user, q.asked_name),
      })),
    });
  } catch (err) {
    return withdrawalErrorResponse(err, 'case withdrawal');
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { case: c } = await loadCaseForCaller(
      ctx,
      (await params).id,
      caseStore()
    );
    const body = await readJsonObject(request);
    const reason = typeof body?.reason === 'string' ? body.reason : '';
    const { data, error } = await supabaseAdmin().rpc('case_withdrawal_open', {
      p_actor: ctx.userId,
      p_case: c.id,
      p_reason: reason,
    });
    check('case_withdrawal_open', error);
    return NextResponse.json({ id: data }, { status: 201 });
  } catch (err) {
    return withdrawalErrorResponse(err, 'open withdrawal');
  }
}
