// ============================================================
// GET /api/v1/deals — list deals (scope: deals:read)
//
// Keyset-paginated, newest first. Filters: `?status=` (open/won/lost),
// `?pipeline_id=`, `?stage_id=`, `?contact_id=`, and `?owner=` (an auth
// user id: deals assigned to them, or created by them and assigned to
// nobody, as the app's `deal_owner()` decides). Each deal names its
// stage and its owner.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  parseListParams,
  keysetFilter,
  buildPage,
} from '@/lib/api/v1/pagination';
import {
  DEAL_COLUMNS,
  DEAL_STATUSES,
  loadPeople,
  loadStageNames,
  serializeDeal,
} from '@/lib/api/v1/deals';
import { isUuid } from '@/lib/chat/mentions';

type Row = { id: string; created_at: string } & Record<string, unknown>;

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    const { limit, cursor } = parseListParams(request);
    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    if (status && !(DEAL_STATUSES as readonly string[]).includes(status))
      return fail('bad_request', "'status' must be open, won or lost", 400);
    const ids: Record<string, string | null> = {};
    for (const key of ['pipeline_id', 'stage_id', 'contact_id', 'owner']) {
      const v = url.searchParams.get(key);
      if (v && !isUuid(v))
        return fail('bad_request', `'${key}' must be a uuid`, 400);
      ids[key] = v;
    }

    let query = ctx.supabase
      .from('deals')
      .select(DEAL_COLUMNS)
      .eq('account_id', ctx.accountId);
    if (status) query = query.eq('status', status);
    if (ids.pipeline_id) query = query.eq('pipeline_id', ids.pipeline_id);
    if (ids.stage_id) query = query.eq('stage_id', ids.stage_id);
    if (ids.contact_id) query = query.eq('contact_id', ids.contact_id);
    if (ids.owner) {
      const { data: profile, error } = await ctx.supabase
        .from('profiles')
        .select('id')
        .eq('account_id', ctx.accountId)
        .eq('user_id', ids.owner)
        .maybeSingle();
      if (error) {
        console.error('[api/v1/deals] owner lookup error:', error.code);
        return fail('internal', 'Failed to list deals', 500);
      }
      query = profile
        ? query.or(
            `assigned_to.eq.${profile.id},and(assigned_to.is.null,user_id.eq.${ids.owner})`
          )
        : query.is('assigned_to', null).eq('user_id', ids.owner);
    }
    query = query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);
    const kf = keysetFilter(cursor);
    if (kf) query = query.or(kf);

    const { data, error } = await query;
    if (error) {
      console.error('[api/v1/deals] list error:', error.code);
      return fail('internal', 'Failed to list deals', 500);
    }
    const { items, nextCursor } = buildPage((data ?? []) as Row[], limit);
    const [stageNames, people] = await Promise.all([
      loadStageNames(
        ctx.supabase,
        ctx.accountId,
        items.map((d) => d.stage_id as string).filter(Boolean)
      ),
      loadPeople(ctx.supabase, ctx.accountId, {
        profileIds: items.map((d) => d.assigned_to as string).filter(Boolean),
        userIds: items.map((d) => d.user_id as string).filter(Boolean),
      }),
    ]);
    return okList(
      items.map((d) => serializeDeal(d, stageNames, people)),
      nextCursor
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
