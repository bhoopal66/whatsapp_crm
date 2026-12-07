// ============================================================
// /api/v1/tasks/{id}
//
// GET   (scope tasks:read)  — read one task.
// PATCH (scope tasks:write) — change the fields given: status
//       (open/done/cancelled), title, note, due_at, assigned_to (a
//       user id, or null to unassign). Links and kind never change.
//       `if_updated_at` refuses the write with 409 when the task
//       changed since that time, so a client cannot close or reassign
//       a task a colleague just changed.
//
// Account-scoped: a foreign or malformed id → 404. tasks_guard (085)
// binds the service role too: it stamps completed_at on leaving open,
// clears it on reopen, and refuses an assignee who cannot hold a task (agent and up, active);
// the assignee is also checked here first for a clear 400. A new
// assignee gets the usual task_assigned notification (the trigger's).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  PERSONAL_CHAT_TASK_FILTERS,
  TASK_COLUMNS,
  TASK_READ_SELECT,
  loadPeople,
  serializeTask,
} from '@/lib/api/v1/deals';
import { parseApiTaskPatch, taskUpdateRow } from '@/lib/api/v1/task-patch';
import { isUuid } from '@/lib/chat/mentions';
import { TASK_HOLDER_ROLES } from '@/lib/tasks/system';

type Params = { params: Promise<{ id: string }> };
type Row = Record<string, unknown>;

async function readTask(
  db: SupabaseClient,
  accountId: string,
  id: string
): Promise<Row | null> {
  // A task on a personal chat reads as unknown (TASK_READ_SELECT), so
  // GET answers 404 and PATCH stops here, before any write.
  const { data, error } = await db
    .from('tasks')
    .select(TASK_READ_SELECT)
    .eq('id', id)
    .eq('account_id', accountId)
    .is(PERSONAL_CHAT_TASK_FILTERS.embedIsNull, null)
    .or(PERSONAL_CHAT_TASK_FILTERS.keep)
    .maybeSingle();
  if (error) throw error;
  return (data as Row | null) ?? null;
}

async function present(db: SupabaseClient, accountId: string, row: Row) {
  const people = await loadPeople(db, accountId, {
    userIds: row.assigned_to ? [row.assigned_to as string] : [],
  });
  return serializeTask(row, people);
}

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'tasks:read');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Task not found', 404);
    const row = await readTask(ctx.supabase, ctx.accountId, id);
    if (!row) return fail('not_found', 'Task not found', 404);
    return ok(await present(ctx.supabase, ctx.accountId, row));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireApiKey(request, 'tasks:write');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Task not found', 404);
    const parsed = parseApiTaskPatch(await request.json().catch(() => null));
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const { patch } = parsed;
    const db = ctx.supabase;

    const current = await readTask(db, ctx.accountId, id);
    if (!current) return fail('not_found', 'Task not found', 404);

    if (patch.assigned_to) {
      const { data, error } = await db
        .from('profiles')
        .select('user_id')
        .eq('account_id', ctx.accountId)
        .eq('user_id', patch.assigned_to)
        .in('account_role', [...TASK_HOLDER_ROLES])
        .is('deactivated_at', null)
        .maybeSingle();
      if (error) throw error;
      if (!data)
        return fail(
          'bad_request',
          "'assigned_to' must be an active agent, team leader, admin or owner of this workspace",
          400
        );
    }

    if (
      patch.if_updated_at &&
      // Compared as instants: the client may send a differently
      // formatted copy of the same time.
      Date.parse(patch.if_updated_at) !==
        Date.parse(current.updated_at as string)
    )
      return fail(
        'conflict',
        'The task changed since if_updated_at; read it again',
        409
      );

    let update = db
      .from('tasks')
      .update(taskUpdateRow(patch))
      .eq('id', id)
      .eq('account_id', ctx.accountId);
    if (patch.if_updated_at)
      update = update.eq('updated_at', current.updated_at as string);
    const { data: written, error } = await update.select(TASK_COLUMNS);
    if (error) {
      // tasks_guard's refusal (an assignee who left meanwhile) or a
      // CHECK constraint.
      if (error.code === '23514' || error.code === '23503')
        return fail(
          'bad_request',
          'The change was refused: check its values and assignee',
          400
        );
      throw error;
    }
    if (!written || written.length === 0) {
      // No row matched: deleted meanwhile, or changed since it was read.
      if (!(await readTask(db, ctx.accountId, id)))
        return fail('not_found', 'Task not found', 404);
      return fail(
        'conflict',
        'The task changed since it was read; read it again',
        409
      );
    }
    return ok(await present(db, ctx.accountId, written[0] as Row));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
