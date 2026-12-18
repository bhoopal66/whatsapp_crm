// ============================================================
// GET /api/v1/deals/{id}/history (scope deals:read): the deal's changes
// of stage, status, expected close date and value, oldest first
// (migration 455), at most DEAL_HISTORY_LIMIT. Account-scoped: a
// foreign or malformed id is 404. A deal created before 455 has history
// from its first change after it.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { loadPeople, loadStageNames, readApiDeal } from '@/lib/api/v1/deals';
import {
  DEAL_HISTORY_COLUMNS,
  DEAL_HISTORY_LIMIT,
  historyStageIds,
  serializeDealHistory,
} from '@/lib/api/v1/deal-history';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };
type Row = Record<string, unknown>;

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Deal not found', 404);
    const db = ctx.supabase;
    const found = await readApiDeal(db, ctx.accountId, id);
    if (!found) return fail('not_found', 'Deal not found', 404);

    const { data, error } = await db
      .from('deal_history')
      .select(DEAL_HISTORY_COLUMNS)
      .eq('deal_id', id)
      .eq('account_id', ctx.accountId)
      .order('changed_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(DEAL_HISTORY_LIMIT);
    if (error) {
      console.error('[api/v1/deals/history] read error:', error.code);
      return fail('internal', 'Failed to read the deal history', 500);
    }
    const rows = (data ?? []) as Row[];
    const [stageNames, people] = await Promise.all([
      loadStageNames(db, ctx.accountId, historyStageIds(rows)),
      loadPeople(db, ctx.accountId, {
        userIds: rows
          .map((r) => r.changed_by as string | null)
          .filter((v): v is string => !!v),
      }),
    ]);
    return ok(serializeDealHistory(rows, stageNames, people));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
