// ============================================================
// POST /api/cases/[id]/change-checks/[findingId]/dismiss — set an open
// change-check finding aside (427's `change_check_dismiss`).
//
// TENANCY: the case is checked against the caller's ACTIVE workspace and
// their live case role first (loadCaseForCaller), then the finding is read
// through the caller's RLS client and must be on this case (404 if not).
// The RPC runs as the caller (`authenticated`) and decides: maker, checker
// or owner/admin. 42501 → 403, a resolved finding (55000 RESOLVED) → 409,
// 22023 → 400. A second dismiss answers the finding as it stands.
// Answers `{ finding: { id, status, resolvedAt, dismissedBy } }`.
// ============================================================

import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import {
  badRequest,
  caseErrorResponse,
  CaseHttpError,
  isUuid,
  loadCaseForCaller,
} from '@/lib/cases/http';
import { caseStore } from '@/lib/cases/server';
import { CaseStoreError } from '@/lib/cases/store';

type Params = { params: Promise<{ id: string; findingId: string }> };

const NOT_FOUND = 'Finding not found';

/** The RPC's refusals as answers; null for an error that is a 500. */
function refusal(error: {
  code?: string;
  hint?: string;
}): CaseHttpError | null {
  if (error.code === '42501')
    return new CaseHttpError(403, "You can't dismiss this finding");
  if (error.code === '55000' && error.hint === 'RESOLVED')
    return new CaseHttpError(409, 'This finding is already resolved', {
      code: 'RESOLVED',
    });
  if (error.code === '22023') return badRequest('A finding id is required');
  return null;
}

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id, findingId } = await params;
    const { case: c } = await loadCaseForCaller(
      ctx,
      id,
      caseStore(ctx.accountId)
    );
    if (!isUuid(findingId)) throw new CaseHttpError(404, NOT_FOUND);

    const own = await ctx.supabase
      .from('change_check_findings')
      .select('id')
      .eq('id', findingId)
      .eq('account_id', ctx.accountId)
      .eq('case_id', c.id)
      .maybeSingle();
    if (own.error)
      throw new CaseStoreError('change_check_findings', own.error.code ?? null);
    if (!own.data) throw new CaseHttpError(404, NOT_FOUND);

    const { data, error } = await ctx.supabase.rpc('change_check_dismiss', {
      p_id: findingId,
    });
    if (error)
      throw (
        refusal(error) ??
        new CaseStoreError('change_check_dismiss', error.code ?? null)
      );
    const row = (data ?? {}) as Record<string, unknown>;
    return NextResponse.json({
      finding: {
        id: row.id ?? findingId,
        status: row.status ?? null,
        resolvedAt: row.resolved_at ?? null,
        dismissedBy: row.dismissed_by ?? null,
      },
    });
  } catch (err) {
    return caseErrorResponse(err, 'change-checks dismiss POST');
  }
}
