// GET /api/withdrawals — every unanswered question the agents put to the
// caller in the active workspace (migration 427).
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/submission-groups/server';
import { check, withdrawalErrorResponse } from '@/lib/withdrawals/http';

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { data, error } = await supabaseAdmin().rpc('case_my_questions', {
      p_actor: ctx.userId,
      p_account: ctx.accountId,
    });
    check('case_my_questions', error);
    return NextResponse.json({ questions: data ?? [] });
  } catch (err) {
    return withdrawalErrorResponse(err, 'my questions');
  }
}
