// ============================================================
// PATCH /api/v1/tasks/{id}: the body, read and checked without I/O.
// The route then checks the assignee against the database before one
// guarded UPDATE.
//
// Only the fields given are written, like the app's own task edit
// (lib/tasks/requests.ts parseTaskPatch): a field left out keeps its
// value. Links (contact, conversation, deal) and kind never change
// here, as in the app: tasks_guard keeps a task's identity.
// ============================================================

import {
  TASK_NOTE_MAX,
  TASK_STATUSES,
  TASK_TITLE_MAX,
  type TaskStatus,
} from '@/lib/tasks/types';
import { zonedInstant } from './list-filters';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FIELDS = [
  'status',
  'title',
  'note',
  'due_at',
  'assigned_to',
  'if_updated_at',
] as const;

export interface TaskPatch {
  /** open, done or cancelled; the guard stamps or clears completed_at. */
  status?: TaskStatus;
  title?: string;
  note?: string | null;
  due_at?: string | null;
  /** An auth user id, or null to leave the task unassigned. */
  assigned_to?: string | null;
  /** Refuse (409) if the task changed since this `updated_at`. */
  if_updated_at?: string;
}

export type ParsedTaskPatch =
  { ok: true; patch: TaskPatch } | { ok: false; message: string };

export function parseApiTaskPatch(body: unknown): ParsedTaskPatch {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'The body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter(
    (k) => !(FIELDS as readonly string[]).includes(k)
  );
  if (unknown.length)
    return { ok: false, message: `Unknown field '${unknown[0]}'` };
  const patch: TaskPatch = {};

  if ('status' in b) {
    if (!(TASK_STATUSES as readonly unknown[]).includes(b.status))
      return {
        ok: false,
        message: "'status' must be open, done or cancelled",
      };
    patch.status = b.status as TaskStatus;
  }
  if ('title' in b) {
    const t = typeof b.title === 'string' ? b.title.trim() : '';
    if (!t || t.length > TASK_TITLE_MAX)
      return {
        ok: false,
        message: `'title' must be text of 1 to ${TASK_TITLE_MAX} characters`,
      };
    patch.title = t;
  }
  if ('note' in b) {
    const n = b.note;
    if (n !== null && (typeof n !== 'string' || n.length > TASK_NOTE_MAX))
      return {
        ok: false,
        message: `'note' must be text of at most ${TASK_NOTE_MAX} characters, or null`,
      };
    patch.note = n === null ? null : (n as string).trim() || null;
  }
  if ('due_at' in b) {
    const d = b.due_at;
    // An instant needs its zone ("09:00" alone is a different time in
    // Dubai and in UTC), and a real date: `Date.parse` would store
    // "x+0400" as the year 400 and roll 30 February into March.
    const at = typeof d === 'string' ? zonedInstant(d) : null;
    if (d === null) patch.due_at = null;
    else if (at) patch.due_at = at;
    else
      return {
        ok: false,
        message: "'due_at' must be an ISO 8601 time with a time zone, or null",
      };
  }
  if ('assigned_to' in b) {
    const a = b.assigned_to;
    if (a !== null && (typeof a !== 'string' || !UUID.test(a)))
      return { ok: false, message: "'assigned_to' must be a user id or null" };
    patch.assigned_to = a as string | null;
  }
  if ('if_updated_at' in b) {
    const t = b.if_updated_at;
    if (typeof t !== 'string' || Number.isNaN(Date.parse(t)))
      return { ok: false, message: "'if_updated_at' must be a timestamp" };
    patch.if_updated_at = t;
  }
  const changes = Object.keys(patch).filter((k) => k !== 'if_updated_at');
  if (changes.length === 0) return { ok: false, message: 'Nothing to change' };
  return { ok: true, patch };
}

/** The columns to write: the patch without its precondition. */
export function taskUpdateRow(patch: TaskPatch): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { if_updated_at, ...row } = patch;
  return row;
}
