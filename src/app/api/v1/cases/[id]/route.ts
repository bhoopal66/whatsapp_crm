// ============================================================
// GET /api/v1/cases/{id} — one bank application case (scope
// cases:read), read as the key's creator: its status, outcome and
// document checklist (which required documents are still missing). A
// case of another workspace, or one the creator cannot open, is 404.
// Never notes, files, bank contacts or the audit trail.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { loadPeople } from '@/lib/api/v1/deals';
import { serializeCase } from '@/lib/api/v1/cases';
import {
  DEPARTMENT_RESTRICTED,
  NO_CREATOR,
  creatorSalesRestricted,
  readCaseForKey,
} from '@/lib/api/v1/case-read';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'cases:read');
    if (!ctx.createdBy) return fail('forbidden', NO_CREATOR, 403);
    const reader = { accountId: ctx.accountId, userId: ctx.createdBy };
    if (await creatorSalesRestricted(ctx.supabase, reader))
      return fail('forbidden', DEPARTMENT_RESTRICTED, 403);
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Case not found', 404);
    const read = await readCaseForKey(reader, id);
    if (!read) return fail('not_found', 'Case not found', 404);
    const people = await loadPeople(ctx.supabase, ctx.accountId, {
      userIds: [read.case.agentId, read.case.coordinatorId].filter(
        (x): x is string => !!x
      ),
    });
    return ok(serializeCase(read.case, read.checklist, people));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
