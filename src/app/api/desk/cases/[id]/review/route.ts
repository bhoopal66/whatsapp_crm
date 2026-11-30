// POST /api/desk/cases/[id]/review — ask the case file reviewer for a
// fresh draft of a desk case (migration 376): `{ queued }`, false when one
// is already on its way (a pending draft, or the case queued). The way out
// of the Ready check's NO_SIGN_OFF / SIGN_OFF_STALE: 225 queues a review
// only when a file passes, so a case whose files passed before the
// reviewer was switched on, or whose draft was rejected, never got one.
// Writers of the case (the database decides: NOT_ALLOWED); CASE_NOT_FOUND
// outside the caller's active account; REVIEWER_OFF; CASE_CLOSED.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { deskErrorResponse, requireUuid } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const caseId = requireUuid((await params).id, 'id');
    const queued = await new DeskStore(supabaseAdmin()).requestReview(
      ctx.userId,
      ctx.accountId,
      caseId
    );
    return NextResponse.json({ queued });
  } catch (err) {
    return deskErrorResponse(err, 'review request');
  }
}
