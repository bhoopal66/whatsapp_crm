// PUT /api/desk/judge/thresholds/[question] — `{ strong, possible }`, each
// null (that band is never given) or a probability in (0, 1], Possible at
// or below Strong. Owners and admins, after the shadow evaluation
// (migration 350). Setting it again clears a demotion.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { DeskBadRequest, deskErrorResponse, readJson } from '@/lib/desk/http';
import { JUDGE_QUESTION_ID, thresholdValue } from '@/lib/desk/judge';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ question: string }> };

export async function PUT(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { question } = await params;
    if (!JUDGE_QUESTION_ID.test(question))
      throw new DeskBadRequest('not a question id');
    const body = await readJson(request);
    const strong = thresholdValue(body.strong);
    const possible = thresholdValue(body.possible);
    if (strong === undefined || possible === undefined)
      throw new DeskBadRequest('strong and possible: null or 0 to 1');
    const settings = await new DeskStore(supabaseAdmin()).setJudgeThreshold(
      ctx.userId,
      ctx.accountId,
      question,
      strong,
      possible
    );
    return NextResponse.json({ settings });
  } catch (err) {
    return deskErrorResponse(err, 'judge threshold');
  }
}
