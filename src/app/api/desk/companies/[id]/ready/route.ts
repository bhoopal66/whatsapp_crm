// GET /api/desk/companies/[id]/ready — the Ready check (migration 349)
// of each of the company's open cases the caller can read (the columns
// of its merged checklist): `{ cases: [{ caseId, bankCode, check }] }`.
// Ready = every required document passed and valid for the bank's
// minimum, and a person's sign-off newer than the newest file.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { deskErrorResponse, requireUuid } from '@/lib/desk/http';
import { DeskStore } from '@/lib/desk/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const store = new DeskStore(supabaseAdmin());
    const checklist = await store.applicationChecklist(
      ctx.userId,
      ctx.accountId,
      requireUuid((await params).id, 'id')
    );
    const cases = await Promise.all(
      checklist.cases.map(async (c) => ({
        caseId: c.caseId,
        bankCode: c.bankCode,
        check: await store.readyCheck(ctx.userId, ctx.accountId, c.caseId),
      }))
    );
    return NextResponse.json({ cases });
  } catch (err) {
    return deskErrorResponse(err, 'ready check');
  }
}
