/**
 * One of our next steps in a saved call analysis (migration 402) made
 * into a follow-up task (POST /api/pbx/calls/{id}/analysis/tasks). Pure,
 * so the rules are tested without a database:
 *
 *   - only a step marked "us" (our side's promise) becomes a task; the
 *     customer's own steps are theirs to do;
 *   - the step is read from the SAVED report, never from the request:
 *     the request names it by its place and the words it showed, and a
 *     report analysed again since (other steps, other words) is refused
 *     rather than filing a step the person never saw;
 *   - the task goes to the team member on the call, who made the
 *     promise, when the person clicking may see them (449), else to the
 *     person clicking.
 */
import { createHash } from 'node:crypto';

import { TASK_NOTE_MAX, TASK_TITLE_MAX } from '@/lib/tasks/types';

import type { CallInsights } from './report';

export type NextStepPick =
  | { ok: true; title: string; when: string | null }
  | { ok: false; code: 'no_step' | 'not_ours' | 'changed' };

/** The request's step, checked against the saved report. */
export function pickNextStep(
  insights: CallInsights,
  index: number,
  shownAction: string
): NextStepPick {
  const step = Number.isInteger(index) ? insights.nextSteps[index] : undefined;
  if (!step) return { ok: false, code: 'no_step' };
  if (step.action.trim() !== shownAction.trim())
    return { ok: false, code: 'changed' };
  if (step.owner !== 'us') return { ok: false, code: 'not_ours' };
  const title = step.action.trim();
  if (!title) return { ok: false, code: 'no_step' };
  return {
    ok: true,
    // 402 caps an item at 200 characters; the cut is only a backstop.
    title: [...title].slice(0, TASK_TITLE_MAX).join(''),
    when: step.when?.trim() || null,
  };
}

/**
 * The task's source_ref: the call and the step, as
 * `call-step:<call id>:<16 hex of sha256(normalised title)>`. With
 * source 'manual' (all a person may write, 085's tasks_insert) the
 * table's UNIQUE (account_id, source, source_ref) holds one task per
 * step of one call, whoever clicks and however often. The title is
 * normalised (NFC, white space folded, lower case) so the same words
 * always give the same key.
 */
export function nextStepSourceRef(callId: string, title: string): string {
  const norm = title.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 16);
  return `call-step:${callId.toLowerCase()}:${hash}`;
}

/** The task's holder: the team member on the call if visible, else the caller. */
export function nextStepAssignee(args: {
  callUserId: string | null;
  callerId: string;
  visible: ReadonlySet<string>;
}): string {
  const { callUserId, callerId, visible } = args;
  if (!callUserId) return callerId;
  if (callUserId.toLowerCase() === callerId.toLowerCase()) return callerId;
  return visible.has(callUserId.toLowerCase()) ? callUserId : callerId;
}

/** The task's note: where it came from and, if said, when it was due. */
export function nextStepNote(lines: {
  from: string;
  when: string | null;
}): string {
  const note = [lines.from, lines.when].filter(Boolean).join('\n');
  return [...note].slice(0, TASK_NOTE_MAX).join('');
}

/** The request body: `{ step, action }`, else null. */
export function parseNextStepRequest(
  body: unknown
): { step: number; action: string } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (
    typeof b.step !== 'number' ||
    !Number.isInteger(b.step) ||
    b.step < 0 ||
    b.step > 50
  )
    return null;
  if (typeof b.action !== 'string' || !b.action.trim()) return null;
  if (b.action.length > 1000) return null;
  return { step: b.step, action: b.action };
}
