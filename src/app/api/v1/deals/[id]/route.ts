// ============================================================
// GET /api/v1/deals/{id} — read one deal (scope: deals:read).
// Account-scoped: a foreign or malformed id → 404.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  DEAL_COLUMNS,
  loadPeople,
  loadStageNames,
  serializeDeal,
} from '@/lib/api/v1/deals';
import { isUuid } from '@/lib/chat/mentions';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Deal not found', 404);
    const { data, error } = await ctx.supabase
      .from('deals')
      .select(DEAL_COLUMNS)
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (error) {
      console.error('[api/v1/deals] read error:', error.code);
      return fail('internal', 'Failed to read deal', 500);
    }
    if (!data) return fail('not_found', 'Deal not found', 404);
    const d = data as Record<string, unknown>;
    const [stageNames, people] = await Promise.all([
      loadStageNames(
        ctx.supabase,
        ctx.accountId,
        d.stage_id ? [d.stage_id as string] : []
      ),
      loadPeople(ctx.supabase, ctx.accountId, {
        profileIds: d.assigned_to ? [d.assigned_to as string] : [],
        userIds: d.user_id ? [d.user_id as string] : [],
      }),
    ]);
    return ok(serializeDeal(d, stageNames, people));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
