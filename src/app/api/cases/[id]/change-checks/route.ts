// ============================================================
// GET /api/cases/[id]/change-checks — the case's change-check findings
// (427) for the case page's strip. Open findings, plus those resolved or
// dismissed in the last 30 days, each list capped
// (lib/change-checks/view.ts).
//
// TENANCY: the case is checked against the caller's ACTIVE workspace and
// their live case role first (loadCaseForCaller). The findings are then
// read through the CALLER's RLS client, never the service role, so
// `change_check_findings_select` decides who sees which. Answers
// `{ open: FindingView[], closed: FindingView[] }`; a failed read is a
// 500, never an empty strip.
// ============================================================

import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { caseErrorResponse, loadCaseForCaller } from '@/lib/cases/http';
import { caseStore } from '@/lib/cases/server';
import { CaseStoreError } from '@/lib/cases/store';
import {
  changeChecksView,
  closedSince,
  CLOSED_FINDINGS_MAX,
  FINDING_COLUMNS,
  OPEN_FINDINGS_MAX,
} from '@/lib/change-checks/view';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id } = await params;
    const { case: c } = await loadCaseForCaller(
      ctx,
      id,
      caseStore(ctx.accountId)
    );

    const findings = () =>
      ctx.supabase
        .from('change_check_findings')
        .select(FINDING_COLUMNS)
        .eq('account_id', ctx.accountId)
        .eq('case_id', c.id);
    const [open, closed] = await Promise.all([
      findings()
        .eq('status', 'open')
        .order('created_at', { ascending: false })
        .limit(OPEN_FINDINGS_MAX),
      findings()
        .neq('status', 'open')
        .gte('resolved_at', closedSince(new Date()))
        .order('resolved_at', { ascending: false })
        .limit(CLOSED_FINDINGS_MAX),
    ]);
    for (const r of [open, closed])
      if (r.error)
        throw new CaseStoreError('change_check_findings', r.error.code ?? null);

    return NextResponse.json(
      changeChecksView(
        [...(open.data ?? []), ...(closed.data ?? [])],
        ctx,
        c.id
      )
    );
  } catch (err) {
    return caseErrorResponse(err, 'change-checks GET');
  }
}
