// ============================================================
// GET /api/v1/pipelines — the account's pipelines with their stages in
// board order (scope: deals:read). Not paginated: a workspace has a
// handful of pipelines.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { serializePipeline } from '@/lib/api/v1/deals';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    const { data: pipelines, error } = await ctx.supabase
      .from('pipelines')
      .select('id, name, created_at')
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) {
      console.error('[api/v1/pipelines] list error:', error.code);
      return fail('internal', 'Failed to list pipelines', 500);
    }
    const ids = (pipelines ?? []).map((p) => p.id as string);
    let stages: Record<string, unknown>[] = [];
    if (ids.length > 0) {
      const res = await ctx.supabase
        .from('pipeline_stages')
        .select('id, name, position, pipeline_id, win_probability')
        .in('pipeline_id', ids);
      if (res.error) {
        console.error('[api/v1/pipelines] stages error:', res.error.code);
        return fail('internal', 'Failed to list pipelines', 500);
      }
      stages = res.data ?? [];
    }
    return ok((pipelines ?? []).map((p) => serializePipeline(p, stages)));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
