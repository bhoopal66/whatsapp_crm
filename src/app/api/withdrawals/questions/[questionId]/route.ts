// POST /api/withdrawals/questions/[questionId] { answer } — the person a
// question was put to answers it, once (migration 427).
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { readJsonObject } from '@/lib/cases/http';
import { supabaseAdmin } from '@/lib/submission-groups/server';
import {
  assertInAccount,
  check,
  withdrawalErrorResponse,
} from '@/lib/withdrawals/http';

type Params = { params: Promise<{ questionId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const id = (await params).questionId;
    const admin = supabaseAdmin();
    await assertInAccount(admin, 'question', id, ctx.accountId);
    const body = await readJsonObject(request);
    const { error } = await admin.rpc('case_question_answer', {
      p_actor: ctx.userId,
      p_question: id,
      p_answer: typeof body?.answer === 'string' ? body.answer : '',
    });
    check('case_question_answer', error);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return withdrawalErrorResponse(err, 'answer question');
  }
}
