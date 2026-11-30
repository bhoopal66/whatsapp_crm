// GET /api/desk/intake/[id]/judgments — Jev's shown answers on one waiting
// upload -> 200 `{ judgments: [{ questionId, answer, band }] }`. Sorters
// only (403 NOT_ALLOWED otherwise); `[]` unless the upload's bank is in
// mode "On" and a band was given (migration 373). Advice only: a person
// sorts the upload; this reads nothing else and changes nothing.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { deskErrorResponse, requireUuid } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const itemId = requireUuid((await params).id, 'id');
    const judgments = await new DeskStore(supabaseAdmin()).shownJudgments(
      ctx.userId,
      ctx.accountId,
      itemId
    );
    return NextResponse.json({ judgments });
  } catch (err) {
    return deskErrorResponse(err, 'intake judgments');
  }
}
