// ============================================================
// GET  /api/v1/deals — list deals (scope: deals:read)
// POST /api/v1/deals — create a deal (scope: deals:write), see POST below.
//
// Keyset-paginated, newest first. Filters: `?status=` (open/won/lost),
// `?pipeline_id=`, `?stage_id=`, `?contact_id=`, and `?owner=` (an auth
// user id: deals assigned to them, or created by them and assigned to
// nobody, as the app's `deal_owner()` decides), `?close_from=` and
// `?close_to=` (expected close date, inclusive, YYYY-MM-DD) and
// `?updated_since=`, `?stage_entered_before=` (in its stage since before
// then) and `?closed_since=` (won or lost since then), each an ISO time
// with a zone. Each deal names its stage and its owner, and when it
// entered that stage and was closed (migration 416).
// ============================================================

import { isForecastCategory } from '@/lib/pipelines/forecast';
import { requireApiKey } from '@/lib/auth/api-context';
import { ok, okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  parseListParams,
  keysetFilter,
  buildPage,
} from '@/lib/api/v1/pagination';
import {
  DEAL_COLUMNS,
  DEAL_STATUSES,
  loadPeople,
  loadStages,
  serializeDeal,
} from '@/lib/api/v1/deals';
import { isUuid } from '@/lib/chat/mentions';
import { readApiDeal } from '@/lib/api/v1/deals';
import { parseDealCreate } from '@/lib/api/v1/deal-patch';
import { readIdempotencyKey } from '@/lib/api/v1/message-keys';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { STAFF_ROLES } from '@/lib/auth/roles';
import { parseDealFilters } from '@/lib/api/v1/list-filters';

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
    // 464: the rep's forecast call; 'none' for deals with none set.
    const forecast = url.searchParams.get('forecast_category');
    if (
      forecast !== null &&
      forecast !== 'none' &&
      !isForecastCategory(forecast)
    )
      return fail(
        'bad_request',
        "'forecast_category' must be pipeline, best_case, commit, omitted or none",
        400
      );
    const dates = parseDealFilters(url.searchParams);
    if (!dates.ok) return fail('bad_request', dates.message, 400);
    const d = dates.filters;

    let query = ctx.supabase
      .from('deals')
      .select(DEAL_COLUMNS)
      .eq('account_id', ctx.accountId);
    if (status) query = query.eq('status', status);
    if (forecast === 'none') query = query.is('forecast_category', null);
    else if (forecast) query = query.eq('forecast_category', forecast);
    if (ids.pipeline_id) query = query.eq('pipeline_id', ids.pipeline_id);
    if (ids.stage_id) query = query.eq('stage_id', ids.stage_id);
    if (ids.contact_id) query = query.eq('contact_id', ids.contact_id);
    if (d.close_from) query = query.gte('expected_close_date', d.close_from);
    if (d.close_to) query = query.lte('expected_close_date', d.close_to);
    if (d.updated_since) query = query.gte('updated_at', d.updated_since);
    if (d.stage_entered_before)
      query = query.lt('stage_entered_at', d.stage_entered_before);
    if (d.closed_since) query = query.gte('closed_at', d.closed_since);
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
    const [stages, people] = await Promise.all([
      loadStages(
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
      items.map((d) =>
        serializeDeal(d, stages.names, people, stages.probabilities)
      ),
      nextCursor
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

// ------------------------------------------------------------
// POST — create a deal:
//   { title, pipeline_id?, stage_id?, status?, value?, currency?,
//     expected_close_date?, notes?, owner?, contact_id?,
//     conversation_id? }
// The pipeline may be left out when the workspace has one (or when
// stage_id names it); the stage defaults to the pipeline's first. A
// deal about a chat takes the chat's contact and, with no owner given,
// its assigned agent. The creator is the person who made the API key
// while they are active staff here, else the workspace's audit user;
// an unassigned deal counts as theirs (deal_owner()).
// The service role skips deals_link_guard (286), so its checks are
// made here. An Idempotency-Key (header or `idempotency_key`) is stored
// as deals.api_ref (385): a retry answers 200 with the first deal.
// ------------------------------------------------------------

const DEAL_FAIL = 'Failed to create the deal';

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'deals:write');
    const body = await request.json().catch(() => null);
    const parsed = parseDealCreate(body);
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const c = parsed.create;
    const idem = readIdempotencyKey(
      request.headers.get('idempotency-key'),
      (body as Record<string, unknown>).idempotency_key
    );
    const apiRef = idem ? `key:${idem}` : null;
    const db = ctx.supabase;
    const acct = ctx.accountId;

    const existing = async () => {
      if (!apiRef) return null;
      const { data, error } = await db
        .from('deals')
        .select('id')
        .eq('account_id', acct)
        .eq('api_ref', apiRef)
        .maybeSingle();
      if (error) throw error;
      return data ? await readApiDeal(db, acct, data.id as string) : null;
    };
    const before = await existing();
    if (before) return ok(before.deal, 200);

    // The chat: this workspace's, not personal; it lends its contact
    // and, with no owner given, its assigned agent.
    let contactId = c.contact_id ?? null;
    let ownerUserId: string | null | undefined = c.owner;
    if (c.conversation_id) {
      const { data, error } = await db
        .from('conversations')
        .select('contact_id, assigned_agent_id')
        .eq('id', c.conversation_id)
        .eq('account_id', acct)
        .is('personal_owner_id', null)
        .maybeSingle();
      if (error) throw error;
      if (!data)
        return fail('bad_request', 'conversation_id was not found', 400);
      // A contact given must be the chat's own: one customer per deal.
      const chatContact = (data.contact_id as string | null) ?? null;
      if (contactId && chatContact && chatContact !== contactId)
        return fail(
          'bad_request',
          "'contact_id' is not the contact of 'conversation_id'",
          400
        );
      contactId ??= chatContact;
      if (ownerUserId === undefined)
        ownerUserId = (data.assigned_agent_id as string | null) ?? null;
    }
    if (contactId) {
      const { data, error } = await db
        .from('contacts')
        .select('id')
        .eq('id', contactId)
        .eq('account_id', acct)
        .maybeSingle();
      if (error) throw error;
      if (!data) return fail('bad_request', 'contact_id was not found', 400);
    }

    // The pipeline and stage.
    let pipelineId = c.pipeline_id ?? null;
    let stageId = c.stage_id ?? null;
    if (!pipelineId && stageId) {
      const { data, error } = await db
        .from('pipeline_stages')
        .select('pipeline_id, pipelines!inner(account_id)')
        .eq('id', stageId)
        .eq('pipelines.account_id', acct)
        .maybeSingle();
      if (error) throw error;
      if (!data) return fail('bad_request', 'stage_id was not found', 400);
      pipelineId = data.pipeline_id as string;
    }
    if (!pipelineId) {
      const { data, error } = await db
        .from('pipelines')
        .select('id')
        .eq('account_id', acct)
        .limit(2);
      if (error) throw error;
      if (!data || data.length !== 1)
        return fail(
          'bad_request',
          data && data.length > 1
            ? "'pipeline_id' is required: this workspace has several pipelines"
            : 'This workspace has no pipeline',
          400
        );
      pipelineId = data[0].id as string;
    } else {
      const { data, error } = await db
        .from('pipelines')
        .select('id')
        .eq('id', pipelineId)
        .eq('account_id', acct)
        .maybeSingle();
      if (error) throw error;
      if (!data) return fail('bad_request', 'pipeline_id was not found', 400);
    }
    {
      let q = db
        .from('pipeline_stages')
        .select('id')
        .eq('pipeline_id', pipelineId);
      q = stageId
        ? q.eq('id', stageId)
        : q.order('position', { ascending: true }).order('id').limit(1);
      const { data, error } = await q;
      if (error) throw error;
      if (!data || data.length === 0)
        return fail(
          'bad_request',
          stageId
            ? "'stage_id' is not a stage of the pipeline"
            : 'The pipeline has no stages',
          400
        );
      stageId = data[0].id as string;
    }

    // The owner, as the profile the deal stores: active staff only.
    const staffProfile = async (userId: string) => {
      const { data, error } = await db
        .from('profiles')
        .select('id')
        .eq('account_id', acct)
        .eq('user_id', userId)
        .in('account_role', [...STAFF_ROLES])
        .is('deactivated_at', null)
        .maybeSingle();
      if (error) throw error;
      return (data?.id as string | undefined) ?? null;
    };
    let assignedTo: string | null = null;
    if (ownerUserId) {
      assignedTo = await staffProfile(ownerUserId);
      // A named owner must be staff; a chat's agent who left is skipped.
      if (!assignedTo && c.owner)
        return fail(
          'bad_request',
          "'owner' must be an active staff member of this workspace",
          400
        );
    }

    // The creator: the key's maker while active staff here.
    const creator =
      ctx.createdBy && (await staffProfile(ctx.createdBy))
        ? ctx.createdBy
        : await resolveAuditUserId(db, acct);

    const row: Record<string, unknown> = {
      account_id: acct,
      user_id: creator,
      pipeline_id: pipelineId,
      stage_id: stageId,
      title: c.title,
      contact_id: contactId,
      conversation_id: c.conversation_id ?? null,
      assigned_to: assignedTo,
      api_ref: apiRef,
    };
    for (const key of [
      'status',
      'value',
      'currency',
      'expected_close_date',
      'notes',
      'next_step',
      'next_step_due',
      'lost_reason',
      'lost_note',
      'forecast_category',
    ] as const)
      if (c[key] !== undefined) row[key] = c[key];

    const { data: inserted, error } = await db
      .from('deals')
      .insert(row)
      .select('id')
      .single();
    if (error) {
      // The same key won a race: answer the deal it created.
      if (error.code === '23505' && apiRef) {
        const won = await existing();
        if (won) return ok(won.deal, 200);
      }
      if (['23514', '23503', '22003'].includes(error.code ?? ''))
        return fail(
          'bad_request',
          'The deal was refused: check its values',
          400
        );
      console.error('[api/v1/deals] create error:', error.code);
      return fail('internal', DEAL_FAIL, 500);
    }
    const created = await readApiDeal(db, acct, inserted.id as string);
    if (!created) return fail('internal', DEAL_FAIL, 500);
    return ok(created.deal, 201);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
