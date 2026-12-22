// ============================================================
// /api/v1/activities (migration 463)
//
// GET  (scope activities:read) — logged calls, meetings, WhatsApp
//      exchanges and emails, keyset-paginated, newest logged first.
//      Filters: `?deal_id=`, `?contact_id=` (the customer's, on them or
//      on any deal), `?kind=`, `?logged_by=` (an auth user id),
//      `?since=` / `?until=` (when it happened: ISO times with a zone).
// POST (scope activities:write) — log one that already happened:
//      { kind, occurred_at, title, summary?, deal_id?, contact_id? }
//      With a deal and no contact it takes the deal's customer; a
//      contact given with a deal must be the deal's customer (when the
//      deal has one). logged_by is null: it came through the API.
//
// Account-scoped: ids of another workspace are refused as not found.
// The service role skips the table's row rules, so the workspace
// checks are made here.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  parseListParams,
  keysetFilter,
  buildPage,
} from '@/lib/api/v1/pagination';
import {
  ACTIVITY_COLUMNS,
  parseActivityCreate,
  serializeActivity,
  type ApiActivity,
} from '@/lib/api/v1/activities';
import { loadPeople } from '@/lib/api/v1/deals';
import { parseActivityFilters } from '@/lib/api/v1/list-filters';
import { isActivityKind } from '@/lib/pipelines/activities';
import { isUuid } from '@/lib/chat/mentions';

type Row = { id: string; created_at: string } & Record<string, unknown>;

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'activities:read');
    const { limit, cursor } = parseListParams(request);
    const url = new URL(request.url);
    const db = ctx.supabase;

    const ids: Record<string, string> = {};
    for (const key of ['deal_id', 'contact_id', 'logged_by']) {
      const all = url.searchParams.getAll(key);
      if (all.length > 1)
        return fail('bad_request', `'${key}' must be given once`, 400);
      if (!all.length) continue;
      if (!isUuid(all[0]))
        return fail('bad_request', `'${key}' must be a uuid`, 400);
      ids[key] = all[0];
    }
    const kind = url.searchParams.get('kind');
    if (kind !== null && !isActivityKind(kind))
      return fail(
        'bad_request',
        "'kind' must be call, meeting, whatsapp, email or other",
        400
      );
    const dates = parseActivityFilters(url.searchParams);
    if (!dates.ok) return fail('bad_request', dates.message, 400);

    let query = db
      .from('sales_activities')
      .select(ACTIVITY_COLUMNS)
      .eq('account_id', ctx.accountId);
    if (ids.deal_id) query = query.eq('deal_id', ids.deal_id);
    if (ids.logged_by) query = query.eq('created_by', ids.logged_by);
    if (ids.contact_id) {
      // The customer's activities: logged on them, or on a deal of theirs.
      const { data: deals, error } = await db
        .from('deals')
        .select('id')
        .eq('account_id', ctx.accountId)
        .eq('contact_id', ids.contact_id)
        .limit(500);
      if (error) throw error;
      const dealIds = (deals ?? []).map((d) => d.id as string);
      query = query.or(
        dealIds.length
          ? `contact_id.eq.${ids.contact_id},deal_id.in.(${dealIds.join(',')})`
          : `contact_id.eq.${ids.contact_id}`
      );
    }
    if (kind) query = query.eq('kind', kind);
    if (dates.filters.since)
      query = query.gte('occurred_at', dates.filters.since);
    if (dates.filters.until)
      query = query.lt('occurred_at', dates.filters.until);
    query = query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);
    const kf = keysetFilter(cursor);
    if (kf) query = query.or(kf);

    const { data, error } = await query;
    if (error) {
      console.error('[api/v1/activities] list error:', error.code);
      return fail('internal', 'Failed to list activities', 500);
    }
    const { items, nextCursor } = buildPage((data ?? []) as Row[], limit);
    const people = await loadPeople(db, ctx.accountId, {
      userIds: items
        .map((r) => r.created_by as string | null)
        .filter((v): v is string => !!v),
    });
    return okList(
      items
        .map((r) => serializeActivity(r, people))
        .filter((a): a is ApiActivity => a !== null),
      nextCursor
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'activities:write');
    const parsed = parseActivityCreate(await request.json().catch(() => null));
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const a = parsed.activity;
    const db = ctx.supabase;

    let contactId = a.contact_id;
    if (a.deal_id) {
      const { data, error } = await db
        .from('deals')
        .select('contact_id')
        .eq('id', a.deal_id)
        .eq('account_id', ctx.accountId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return fail('bad_request', 'deal_id was not found', 400);
      const dealContact = (data.contact_id as string | null) ?? null;
      if (contactId && dealContact && dealContact !== contactId)
        return fail(
          'bad_request',
          "'contact_id' is not the contact of 'deal_id'",
          400
        );
      contactId ??= dealContact;
    }
    if (contactId) {
      const { data, error } = await db
        .from('contacts')
        .select('id')
        .eq('id', contactId)
        .eq('account_id', ctx.accountId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return fail('bad_request', 'contact_id was not found', 400);
    }

    const { data: row, error } = await db
      .from('sales_activities')
      .insert({
        account_id: ctx.accountId,
        deal_id: a.deal_id,
        contact_id: contactId,
        kind: a.kind,
        occurred_at: a.occurred_at,
        title: a.title,
        summary: a.summary,
      })
      .select(ACTIVITY_COLUMNS)
      .single();
    if (error) {
      // The deal or customer deleted meanwhile, or a value the
      // database refuses.
      if (error.code === '23503' || error.code === '23514')
        return fail(
          'bad_request',
          'The activity was refused: check its deal, contact and values',
          400
        );
      throw error;
    }
    const activity = serializeActivity(
      row as Row,
      await loadPeople(db, ctx.accountId, {})
    );
    if (!activity) throw new Error('activity: unknown kind written');
    return ok(activity, 201);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
