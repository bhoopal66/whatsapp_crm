// ============================================================
// /api/v1/activities/{id} (migration 463)
//
// GET    (scope activities:read)  — one activity.
// DELETE (scope activities:write) — remove an activity logged through
//        the API (logged_by null), to take back a mistaken entry. One a
//        person logged in the app is theirs: refused with 403.
//
// Account-scoped: a foreign or malformed id is 404.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { ACTIVITY_COLUMNS, serializeActivity } from '@/lib/api/v1/activities';
import { loadPeople } from '@/lib/api/v1/deals';
import { isUuid } from '@/lib/chat/mentions';

type Params = { params: Promise<{ id: string }> };
type Row = Record<string, unknown>;

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'activities:read');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Activity not found', 404);
    const { data, error } = await ctx.supabase
      .from('sales_activities')
      .select(ACTIVITY_COLUMNS)
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return fail('not_found', 'Activity not found', 404);
    const by = (data as Row).created_by as string | null;
    const people = await loadPeople(ctx.supabase, ctx.accountId, {
      userIds: by ? [by] : [],
    });
    const activity = serializeActivity(data as Row, people);
    if (!activity) return fail('not_found', 'Activity not found', 404);
    return ok(activity);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'activities:write');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Activity not found', 404);
    const db = ctx.supabase;
    const { data, error } = await db
      .from('sales_activities')
      .select('id, created_by')
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return fail('not_found', 'Activity not found', 404);
    if (data.created_by)
      return fail(
        'forbidden',
        'Only an activity logged through the API can be removed through it',
        403
      );
    const { error: delError } = await db
      .from('sales_activities')
      .delete()
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .is('created_by', null);
    if (delError) throw delError;
    return ok({ id, deleted: true });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
