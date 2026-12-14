// ============================================================
// GET /api/v1/cases — bank application cases (scope cases:read), read
// as the key's creator: only the cases that person can open in the app
// (lib/api/v1/cases.ts says why). Open cases only unless
// include_closed=true. Filters: bank (code), stage, agent (a user id),
// documents_missing, include_closed. Paginated with the case inbox's
// own order (most overdue first).
//
// With contact_id: that customer's cases, newest first, each in full as
// GET /api/v1/cases/{id} answers it (with its document checklist), not
// paginated; it combines only with include_closed.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import {
  ApiError,
  okList,
  fail,
  toApiErrorResponse,
} from '@/lib/api/v1/respond';
import { parseListParams } from '@/lib/api/v1/pagination';
import { loadPeople } from '@/lib/api/v1/deals';
import {
  decodeCaseCursor,
  encodeCaseCursor,
  inboxFilters,
  parseCaseFilters,
  serializeCase,
  serializeCaseRow,
} from '@/lib/api/v1/cases';
import {
  DEPARTMENT_RESTRICTED,
  NO_CREATOR,
  contactCaseIds,
  creatorSalesRestricted,
  readCaseForKey,
} from '@/lib/api/v1/case-read';
import { caseInbox } from '@/lib/cases/server';
import { CaseInboxRefusedError } from '@/lib/cases/inbox';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'cases:read');
    if (!ctx.createdBy) return fail('forbidden', NO_CREATOR, 403);
    const reader = { accountId: ctx.accountId, userId: ctx.createdBy };
    if (await creatorSalesRestricted(ctx.supabase, reader))
      return fail('forbidden', DEPARTMENT_RESTRICTED, 403);
    const url = new URL(request.url);
    const parsed = parseCaseFilters(url.searchParams);
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const f = parsed.filters;

    if (f.contact_id) {
      if (
        f.bank ||
        f.stage ||
        f.agent ||
        f.documents_missing !== undefined ||
        url.searchParams.has('cursor')
      )
        return fail(
          'bad_request',
          "'contact_id' combines only with 'include_closed'",
          400
        );
      const ids = await contactCaseIds(
        ctx.supabase,
        ctx.accountId,
        f.contact_id
      );
      const found = [];
      for (const id of ids) {
        const read = await readCaseForKey(reader, id);
        if (!read) continue;
        if (!f.include_closed && read.case.closedAt !== null) continue;
        found.push(read);
      }
      const people = await loadPeople(ctx.supabase, ctx.accountId, {
        userIds: found.flatMap((r) =>
          [r.case.agentId, r.case.coordinatorId].filter((x): x is string => !!x)
        ),
      });
      return okList(
        found.map((r) => serializeCase(r.case, r.checklist, people)),
        null
      );
    }

    const { limit } = parseListParams(request);
    const page = await caseInbox().list(
      reader.userId,
      reader.accountId,
      inboxFilters(f),
      { limit, after: decodeCaseCursor(url.searchParams.get('cursor')) }
    );
    const people = await loadPeople(ctx.supabase, ctx.accountId, {
      userIds: page.rows.flatMap((r) =>
        [r.agentId, r.coordinatorId].filter((x): x is string => !!x)
      ),
    });
    return okList(
      page.rows.map((r) => serializeCaseRow(r, people)),
      encodeCaseCursor(page.nextCursor)
    );
  } catch (err) {
    if (err instanceof CaseInboxRefusedError) {
      if (err.reason === 'CURSOR_INVALID')
        return fail('bad_request', "'cursor' is not valid", 400);
      if (err.reason === 'FILTER_INVALID')
        return fail('bad_request', 'A filter is not valid', 400);
      if (err.reason === 'NOT_ALLOWED')
        return fail(
          'forbidden',
          "This key's creator cannot open cases in this workspace",
          403
        );
    }
    if (!(err instanceof ApiError))
      console.error(
        '[api/v1/cases] list error:',
        err instanceof Error ? err.name : 'unknown'
      );
    return toApiErrorResponse(err);
  }
}
