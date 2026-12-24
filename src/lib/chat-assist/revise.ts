/**
 * Edit before Confirm, for every Assistant panel.
 *
 * A held proposal is never changed in place: its confirmation is bound
 * to the hash of its arguments. Editing one is
 *
 *   1. the old pending action is read (service role) and must be the
 *      caller's own, in the active workspace, still pending, the same
 *      tool, and differ only in a field a person may edit (a note's
 *      body, a task's title: `EDITABLE_FIELDS`; the staff assistant's
 *      customer note is held by its text's fingerprint, so there that is
 *      what changes);
 *   2. it is denied with the person's nonce, as Dismiss does;
 *   3. the edited arguments are held as a NEW pending action through the
 *      same guarded router, in a run marked as an edit, so the activity
 *      log shows it. The person then confirms that one as usual.
 *
 * The person's own words are what changed; the model sees none of it,
 * and nothing runs without a fresh confirmation.
 */
import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { ConfirmationGate, humanOriginFromChannel } from '@/lib/assist/confirm';
import type { AssistContext } from '@/lib/assist/guard';

import type { ChatAssistRouter } from './router';

/** The fields a person may change on a held proposal, by tool. */
export const EDITABLE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  chat_add_note: ['body'],
  chat_create_task: ['title'],
  case_add_note: ['body'],
  call_create_task: ['title'],
  add_contact_note: ['noteHash'],
};

export function isEditableTool(tool: unknown): tool is string {
  return typeof tool === 'string' && Object.hasOwn(EDITABLE_FIELDS, tool);
}

/** Marks a run whose proposal a person edited (`runId` prefix part). */
export const EDIT_RUN_MARK = '-edit:';

export function editRunId(
  base: 'chat-assist' | 'case-assist' | 'call-assist' | 'staff-assist'
): string {
  return `${base}${EDIT_RUN_MARK}${randomUUID()}`;
}

/**
 * True when `after` has exactly `before`'s keys and differs only in the
 * tool's editable fields (and in at least one of them).
 */
export function onlyEditableChanged(
  tool: string,
  before: unknown,
  after: unknown
): boolean {
  const editable = EDITABLE_FIELDS[tool];
  if (!editable) return false;
  if (
    !before ||
    !after ||
    typeof before !== 'object' ||
    typeof after !== 'object'
  )
    return false;
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const keys = Object.keys(b);
  if (keys.length !== Object.keys(a).length) return false;
  let changed = false;
  for (const k of keys) {
    if (!Object.hasOwn(a, k)) return false;
    if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
    if (!editable.includes(k)) return false;
    changed = true;
  }
  return changed;
}

export type ReviseOutcome =
  | { ok: true; pendingId: string; nonce: string }
  | {
      ok: false;
      code: 'NOT_FOUND' | 'not_editable' | 'changed' | string;
      status: number;
    };

const sameId = (a: unknown, b: string) =>
  typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * Replace a held proposal with the person's edited one. `args` must
 * already have passed the tool's strict parser and the route's scope
 * check; `r` is the panel's router, `ctx` an edit run's context.
 */
export async function reviseHeld(
  admin: SupabaseClient,
  r: ChatAssistRouter,
  ctx: AssistContext,
  call: { pendingId: string; nonce: string; tool: string; args: unknown }
): Promise<ReviseOutcome> {
  if (!isEditableTool(call.tool))
    return { ok: false, code: 'not_editable', status: 400 };
  const { data, error } = await admin
    .from('assist_pending_actions')
    .select('user_id, account_id, tool, args, status')
    .eq('id', call.pendingId)
    .maybeSingle();
  if (error) return { ok: false, code: 'failed', status: 503 };
  const row = data as {
    user_id?: unknown;
    account_id?: unknown;
    tool?: unknown;
    args?: unknown;
    status?: unknown;
  } | null;
  // Another person's or workspace's proposal answers like a missing one.
  if (
    !row ||
    !sameId(row.user_id, ctx.userId) ||
    !sameId(row.account_id, ctx.workspaceId)
  )
    return { ok: false, code: 'NOT_FOUND', status: 404 };
  if (row.status !== 'pending')
    return { ok: false, code: 'NOT_PENDING', status: 409 };
  if (
    row.tool !== call.tool ||
    !onlyEditableChanged(call.tool, row.args, call.args)
  )
    return { ok: false, code: 'not_editable', status: 400 };

  const gate = new ConfirmationGate(admin);
  const denied = await gate.deny(
    humanOriginFromChannel({
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      channel: 'dashboard',
    }),
    call.pendingId,
    call.nonce
  );
  if (!denied.ok)
    return {
      ok: false,
      code: denied.reason === 'WRONG_USER' ? 'NOT_FOUND' : denied.reason,
      status: denied.reason === 'WRONG_USER' ? 404 : 409,
    };

  const held = await r.router.execute(ctx, {
    tool: call.tool,
    args: call.args,
  });
  if (held.status === 'needs_confirmation') {
    const nonce = r.nonces.get(held.pendingId);
    if (nonce) return { ok: true, pendingId: held.pendingId, nonce };
  }
  if (held.status === 'ok')
    throw new Error('assist edit: a WRITE ran without confirmation');
  return {
    ok: false,
    code: held.status === 'denied' ? held.reason : 'failed',
    status:
      held.status === 'denied' && held.reason === 'RATE_LIMITED' ? 429 : 409,
  };
}
