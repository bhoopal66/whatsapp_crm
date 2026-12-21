// ============================================================
// A deal's next step and loss reason (migration 461): the limits and
// the reason list, shared by the deal form and the public API so both
// refuse what the database's CHECKs would.
//
// 461 keeps a loss reason only on a lost deal (deals_loss_reason_scope
// clears it otherwise) and refuses a due date with no step.
// ============================================================

import { localDayKey } from '@/lib/dashboard/date-utils';

export const NEXT_STEP_MAX = 200;
export const LOST_NOTE_MAX = 500;

/** 461's deals_lost_reason_check, in the order the form lists them. */
export const LOST_REASONS = [
  'price',
  'competitor',
  'timing',
  'no_response',
  'not_eligible',
  'other',
] as const;
export type LostReason = (typeof LOST_REASONS)[number];

export function isLostReason(v: unknown): v is LostReason {
  return (LOST_REASONS as readonly unknown[]).includes(v);
}

/** Trimmed text, or null for blank: the form's and the API's reading. */
export function cleanText(v: string | null | undefined): string | null {
  const t = (v ?? '').trim();
  return t ? t : null;
}

export interface NextStepFields {
  next_step: string | null;
  next_step_due: string | null;
}

/**
 * The next step as the database will take it: a blank step clears its
 * due date too (461 refuses a date with no step).
 */
export function normaliseNextStep(
  step: string | null | undefined,
  due: string | null | undefined
): NextStepFields {
  const s = cleanText(step);
  return { next_step: s, next_step_due: s ? due || null : null };
}

/** Whether the due date has passed, by the reader's own calendar day: in
 *  UTC a step due yesterday would stay on time until 4 am in Dubai. */
export function nextStepOverdue(due: string, now: Date): boolean {
  return due < localDayKey(now);
}

export interface LossFields {
  lost_reason: LostReason | null;
  lost_note: string | null;
}

/** The loss reason as the database will take it: kept on a lost deal
 *  only, as deals_loss_reason_scope does. */
export function normaliseLoss(
  status: string | null | undefined,
  reason: string | null | undefined,
  note: string | null | undefined
): LossFields {
  if (status !== 'lost') return { lost_reason: null, lost_note: null };
  return {
    lost_reason: isLostReason(reason) ? reason : null,
    lost_note: cleanText(note),
  };
}
