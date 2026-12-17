// ============================================================
// /api/tasks — list and create tasks (migration 085).
//
// Both run under the caller's own RLS client: the tasks policies decide
// which tasks a member sees and may write, and the table's triggers
// decide who can hold one. Their refusals are mapped by
// `taskDbErrorResponse` (42501 → 403, a trigger's 23514 → 400 with its
// own sentence).
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  CHOOSE_VISIBLE,
  maySee,
  visiblePeople,
} from '@/lib/auth/people-visibility';
import {
  parseCreateTaskBody,
  parseTaskListQuery,
  taskDbErrorResponse,
} from '@/lib/tasks/requests';
import { TASK_COLUMNS } from '@/lib/tasks/types';

/**
 * GET /api/tasks?scope=&contactId=&conversationId=&status=&limit=&hr=
 * &kind=&updatedSince= (viewer+) → `{ tasks, truncated }`; `truncated`
 * says more tasks match than `limit`. `hr=1` narrows to the tasks HR workflow
 * rules opened (migration 200: source automation, ref `hr:…`); left
 * out, nothing changes. Open tasks first (status DESC puts open
 * before done and cancelled), then soonest due, undated last, then
 * newest.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('viewer');
    const params = new URL(request.url).searchParams;
    const parsed = parseTaskListQuery(params);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const hr = params.get('hr');
    if (hr !== null && hr !== '1') {
      return NextResponse.json({ error: 'hr must be 1' }, { status: 400 });
    }
    const { query } = parsed;

    let tasks = supabase
      .from('tasks')
      .select(TASK_COLUMNS)
      .eq('account_id', accountId);
    if (query.scope === 'mine') tasks = tasks.eq('assigned_to', userId);
    if (query.scope === 'contact') {
      tasks = tasks.eq('contact_id', query.contactId);
    }
    if (query.scope === 'conversation') {
      tasks = tasks.eq('conversation_id', query.conversationId);
    }
    if (query.status !== 'all') tasks = tasks.eq('status', query.status);
    if (query.kind) tasks = tasks.eq('kind', query.kind);
    if (query.updatedSince) {
      tasks = tasks.gte('updated_at', query.updatedSince);
    }
    if (hr === '1') {
      tasks = tasks.eq('source', 'automation').like('source_ref', 'hr:%');
    }

    const { data, error } = await tasks
      .order('status', { ascending: false })
      .order('due_at', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(query.limit + 1);
    if (error) {
      console.error('[tasks GET] error:', error);
      return NextResponse.json(
        { error: 'Failed to load tasks' },
        { status: 500 }
      );
    }
    const rows = data ?? [];
    return NextResponse.json({
      tasks: rows.slice(0, query.limit),
      truncated: rows.length > query.limit,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/tasks (agent+) → 201 `{ task }`. A task linked to a chat
 * but not to a contact takes the chat's contact, read through the
 * caller's RLS: a chat they can't see is a 404, never a link. A task is
 * given to oneself or to somebody the caller may see (449).
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const parsed = parseCreateTaskBody(
      await request.json().catch(() => null),
      userId
    );
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const values = { ...parsed.values };
    const to = values.assigned_to;
    if (to && to !== userId && !maySee(await visiblePeople(supabase), to))
      return NextResponse.json({ error: CHOOSE_VISIBLE }, { status: 400 });

    if (values.conversation_id && !values.contact_id) {
      const { data: conversation, error } = await supabase
        .from('conversations')
        .select('contact_id')
        .eq('account_id', accountId)
        .eq('id', values.conversation_id)
        .maybeSingle();
      if (error) return taskDbErrorResponse(error, 'Failed to create task');
      if (!conversation) {
        return NextResponse.json(
          { error: 'Conversation not found' },
          { status: 404 }
        );
      }
      values.contact_id = conversation.contact_id;
    }

    const { data, error } = await supabase
      .from('tasks')
      .insert({ ...values, account_id: accountId, created_by: userId })
      .select(TASK_COLUMNS)
      .single();
    if (error) return taskDbErrorResponse(error, 'Failed to create task');
    return NextResponse.json({ task: data }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
