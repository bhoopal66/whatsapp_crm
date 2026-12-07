// ============================================================
// /api/v1/tasks
//
// GET  (scope tasks:read) — keyset-paginated, newest first. Filters:
//      `?status=` (open/done/cancelled), `?contact_id=`,
//      `?conversation_id=`, `?deal_id=`, `?assigned_to=` (auth user id),
//      `?due_before=` / `?due_after=` (ISO times with a zone; a task
//      with no due time is left out by either).
// POST (scope tasks:write) — create a follow-up task:
//      { title, note?, kind?: 'follow_up' | 'callback', due_at?,
//        contact_id?, conversation_id?, deal_id?, assigned_to? }
//      Written through createSystemTask with source 'api' (381), so the
//      app's guard checks every link and the assignee. With no
//      assignee, a task about a chat goes to the chat's assignee; with
//      no contact, it takes the chat's or the deal's. An
//      `Idempotency-Key` header (or `idempotency_key`) makes a retry
//      return the task the first request created (200) instead of
//      adding one (201).
// ============================================================

import { randomUUID } from 'node:crypto';

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  parseListParams,
  keysetFilter,
  buildPage,
} from '@/lib/api/v1/pagination';
import {
  PERSONAL_CHAT_TASK_FILTERS,
  TASK_COLUMNS,
  TASK_READ_SELECT,
  loadPeople,
  serializeTask,
} from '@/lib/api/v1/deals';
import { readIdempotencyKey } from '@/lib/api/v1/message-keys';
import { isUuid } from '@/lib/chat/mentions';
import { parseTaskFilters, zonedInstant } from '@/lib/api/v1/list-filters';
import { createSystemTask } from '@/lib/tasks/system';
import {
  TASK_NOTE_MAX,
  TASK_STATUSES,
  TASK_TITLE_MAX,
} from '@/lib/tasks/types';

type Row = { id: string; created_at: string } & Record<string, unknown>;

const API_TASK_KINDS = ['follow_up', 'callback'] as const;

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'tasks:read');
    const { limit, cursor } = parseListParams(request);
    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    if (status && !(TASK_STATUSES as readonly string[]).includes(status))
      return fail(
        'bad_request',
        "'status' must be open, done or cancelled",
        400
      );
    // A task on a personal chat is never listed (TASK_READ_SELECT).
    let query = ctx.supabase
      .from('tasks')
      .select(TASK_READ_SELECT)
      .eq('account_id', ctx.accountId)
      .is(PERSONAL_CHAT_TASK_FILTERS.embedIsNull, null)
      .or(PERSONAL_CHAT_TASK_FILTERS.keep);
    if (status) query = query.eq('status', status);
    for (const key of [
      'contact_id',
      'conversation_id',
      'deal_id',
      'assigned_to',
    ]) {
      const v = url.searchParams.get(key);
      if (!v) continue;
      if (!isUuid(v))
        return fail('bad_request', `'${key}' must be a uuid`, 400);
      query = query.eq(key, v);
    }
    const dates = parseTaskFilters(url.searchParams);
    if (!dates.ok) return fail('bad_request', dates.message, 400);
    if (dates.filters.due_before)
      query = query.lt('due_at', dates.filters.due_before);
    if (dates.filters.due_after)
      query = query.gte('due_at', dates.filters.due_after);
    query = query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);
    const kf = keysetFilter(cursor);
    if (kf) query = query.or(kf);

    const { data, error } = await query;
    if (error) {
      console.error('[api/v1/tasks] list error:', error.code);
      return fail('internal', 'Failed to list tasks', 500);
    }
    const { items, nextCursor } = buildPage((data ?? []) as Row[], limit);
    const people = await loadPeople(ctx.supabase, ctx.accountId, {
      userIds: items.map((t) => t.assigned_to as string).filter(Boolean),
    });
    return okList(
      items.map((t) => serializeTask(t, people)),
      nextCursor
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'tasks:write');
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return fail('bad_request', 'The body must be a JSON object', 400);

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > TASK_TITLE_MAX)
      return fail(
        'bad_request',
        `'title' is required, at most ${TASK_TITLE_MAX} characters`,
        400
      );
    const note =
      body.note === undefined || body.note === null
        ? null
        : typeof body.note === 'string' && body.note.length <= TASK_NOTE_MAX
          ? body.note.trim() || null
          : undefined;
    if (note === undefined)
      return fail(
        'bad_request',
        `'note' must be text of at most ${TASK_NOTE_MAX} characters`,
        400
      );
    const kind = body.kind ?? 'follow_up';
    if (!(API_TASK_KINDS as readonly unknown[]).includes(kind))
      return fail('bad_request', "'kind' must be follow_up or callback", 400);
    let dueAt: string | null = null;
    if (body.due_at !== undefined && body.due_at !== null) {
      // Strict (list-filters' zonedInstant): `Date.parse` would store
      // "x+0400" as the year 400 or roll 30 February into March.
      const at =
        typeof body.due_at === 'string' ? zonedInstant(body.due_at) : null;
      if (!at)
        return fail(
          'bad_request',
          "'due_at' must be an ISO 8601 time with a time zone",
          400
        );
      dueAt = at;
    }
    const link: Record<string, string | null> = {};
    for (const key of [
      'contact_id',
      'conversation_id',
      'deal_id',
      'assigned_to',
    ]) {
      const v = body[key];
      if (v === undefined || v === null) link[key] = null;
      else if (isUuid(v)) link[key] = v;
      else return fail('bad_request', `'${key}' must be a uuid`, 400);
    }
    const assigneeGiven = link.assigned_to !== null;
    const idem = readIdempotencyKey(
      request.headers.get('idempotency-key'),
      body.idempotency_key
    );

    // Each link must be this account's; a personal chat is not public.
    // The links must also name one customer: a contact given, the chat's
    // and the deal's (where they have one) must agree.
    const db = ctx.supabase;
    const contactGiven = link.contact_id;
    let chatContact: string | null = null;
    if (link.conversation_id) {
      const { data, error } = await db
        .from('conversations')
        .select('contact_id, assigned_agent_id')
        .eq('id', link.conversation_id)
        .eq('account_id', ctx.accountId)
        .is('personal_owner_id', null)
        .maybeSingle();
      if (error) throw error;
      if (!data)
        return fail('bad_request', 'conversation_id was not found', 400);
      chatContact = (data.contact_id as string | null) ?? null;
      if (contactGiven && chatContact && chatContact !== contactGiven)
        return fail(
          'bad_request',
          "'contact_id' is not the contact of 'conversation_id'",
          400
        );
      link.contact_id ??= chatContact;
      link.assigned_to ??= (data.assigned_agent_id as string | null) ?? null;
    }
    if (link.deal_id) {
      const { data, error } = await db
        .from('deals')
        .select('contact_id')
        .eq('id', link.deal_id)
        .eq('account_id', ctx.accountId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return fail('bad_request', 'deal_id was not found', 400);
      const dealContact = (data.contact_id as string | null) ?? null;
      if (contactGiven && dealContact && dealContact !== contactGiven)
        return fail(
          'bad_request',
          "'contact_id' is not the contact of 'deal_id'",
          400
        );
      if (chatContact && dealContact && dealContact !== chatContact)
        return fail(
          'bad_request',
          "'conversation_id' and 'deal_id' belong to different contacts",
          400
        );
      link.contact_id ??= dealContact;
    }
    if (link.contact_id) {
      const { data, error } = await db
        .from('contacts')
        .select('id')
        .eq('id', link.contact_id)
        .eq('account_id', ctx.accountId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return fail('bad_request', 'contact_id was not found', 400);
    }
    if (link.assigned_to) {
      const { data, error } = await db
        .from('profiles')
        .select('user_id')
        .eq('account_id', ctx.accountId)
        .eq('user_id', link.assigned_to)
        .in('account_role', ['owner', 'admin', 'team_leader', 'agent'])
        // A deactivated member (069/199) cannot hold a new task.
        .is('deactivated_at', null)
        .maybeSingle();
      if (error) throw error;
      // A named assignee must be staff; a chat's agent who has left is
      // skipped, and the task stays unassigned.
      if (!data && assigneeGiven)
        return fail(
          'bad_request',
          'assigned_to must be an active staff member of this workspace',
          400
        );
      if (!data) link.assigned_to = null;
    }

    let created: { id: string; created: boolean };
    try {
      created = await createSystemTask(db, {
        accountId: ctx.accountId,
        kind: kind as (typeof API_TASK_KINDS)[number],
        title,
        note,
        contactId: link.contact_id,
        conversationId: link.conversation_id,
        dealId: link.deal_id,
        assignedTo: link.assigned_to,
        dueAt,
        source: 'api',
        sourceRef: idem ? `key:${idem}` : `api:${randomUUID()}`,
        meta: { api_key_id: ctx.keyId },
      });
    } catch (err) {
      // The guard's word on a link or assignee that changed meanwhile.
      // createSystemTask names the SQL state in its message.
      if (err instanceof Error && err.message.includes('(23514)'))
        return fail(
          'bad_request',
          'The task was refused: check its links and assignee',
          400
        );
      throw err;
    }

    const { data: row, error } = await db
      .from('tasks')
      .select(TASK_COLUMNS)
      .eq('id', created.id)
      .eq('account_id', ctx.accountId)
      .single();
    if (error) throw error;
    const people = await loadPeople(db, ctx.accountId, {
      userIds: row.assigned_to ? [row.assigned_to as string] : [],
    });
    return ok(
      serializeTask(row as Record<string, unknown>, people),
      created.created ? 201 : 200
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
