/**
 * The reading's decisions, pure: when Jev's answer counts, whether one
 * more pass is worth trying, which pass's text is kept and what the
 * staff member is told. tick.ts runs the passes; this decides.
 *
 *   pass 1  the original: PDF text layer, else Tesseract
 *   pass 2  AI vision on the original (setting `ai_vision`, a key)
 *   pass 3  an enhanced copy: Tesseract, then AI vision if allowed
 *           (setting `enhance`, the sidecar configured)
 *
 * Jev decides. No Jev (unavailable, failed or refused), no escalation:
 * the text is kept as `unjudged`. A pass escalates only while no pass has
 * been judged `readable` at p >= JEV_MIN_P. Text from an enhanced copy is
 * never `read`: it is `needs_check` until a person confirms it, or
 * `unreadable` when Jev is sure it is unreadable too.
 */
import type { Readability } from '@/lib/typesafe/questions/doc-read';

/** Jev's answer counts only at or above this probability. */
export const JEV_MIN_P = 0.6;

export type Engine = 'text_layer' | 'tesseract' | 'ai_vision';

export type ReadingStatus =
  | 'pending'
  | 'reading'
  | 'read'
  | 'needs_check'
  | 'confirmed'
  | 'partly'
  | 'unreadable'
  | 'unjudged'
  | 'failed'
  | 'skipped';

export const READING_STATUSES: readonly ReadingStatus[] = [
  'pending',
  'reading',
  'read',
  'needs_check',
  'confirmed',
  'partly',
  'unreadable',
  'unjudged',
  'failed',
  'skipped',
];

/** What Jev said about one pass; null when it was not asked or failed. */
export interface PassJudgment {
  readability: Readability;
  p: number;
  /** Index into the pass's candidate kinds, or null. */
  typeIndex: number | null;
  pType: number;
}

export interface Pass {
  engine: Engine;
  enhanced: boolean;
  text: string;
  judgment: PassJudgment | null;
}

/** The readability that counts: Jev's answer when sure enough, else null. */
export function accepted(j: PassJudgment | null): Readability | null {
  return j && j.p >= JEV_MIN_P ? j.readability : null;
}

/**
 * Whether another pass may follow these: Jev judged every pass so far
 * (no Jev, no escalation) and none of them readable.
 */
export function mayEscalate(passes: readonly Pass[]): boolean {
  if (passes.length === 0) return false;
  if (passes.some((p) => p.judgment === null)) return false;
  return !passes.some((p) => accepted(p.judgment) === 'readable');
}

const RANK: Record<Readability | 'unsure', number> = {
  readable: 3,
  partly: 2,
  unsure: 1,
  unreadable: 0,
};

const rankOf = (p: Pass) =>
  p.text.trim() === '' ? -1 : RANK[accepted(p.judgment) ?? 'unsure'];

/** The pass whose text is kept: the best judged, the later on a tie. */
export function bestPass(passes: readonly Pass[]): Pass | null {
  let best: Pass | null = null;
  for (const p of passes) if (!best || rankOf(p) >= rankOf(best)) best = p;
  return best;
}

/** The status the reading settles with, for the kept pass. */
export function finalStatus(
  passes: readonly Pass[],
  kept: Pass | null
): Exclude<ReadingStatus, 'pending' | 'reading' | 'confirmed' | 'failed'> {
  if (!kept) return 'unreadable';
  const r = accepted(kept.judgment);
  // First: text from an enhanced copy always waits for a person, even when
  // Jev failed on that pass (it must never settle as plain `unjudged`).
  if (kept.enhanced)
    return r === 'unreadable' || kept.text.trim() === ''
      ? 'unreadable'
      : 'needs_check';
  if (passes.some((p) => p.judgment === null)) return 'unjudged';
  if (r === 'readable') return 'read';
  if (r === 'unreadable' || kept.text.trim() === '') return 'unreadable';
  return 'partly';
}

/** A judgment for text with nothing in it: no need to ask anyone. */
export const EMPTY_TEXT_JUDGMENT: PassJudgment = {
  readability: 'unreadable',
  p: 1,
  typeIndex: null,
  pType: 0,
};
