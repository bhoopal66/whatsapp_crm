/**
 * A remember card that replaces an earlier fact can save the note yet fail
 * to mark the earlier one replaced (`brain_remember` answers
 * `replaced: false` with a `replaceError`). The run still succeeds, so the
 * panel needs this to say so instead of showing plain success.
 */
import { replaceErrorKey, type BrainReplaceProblem } from '@/lib/brain/ui';

import type { CardView } from './actions';

export type ReplacePartial = {
  /** A `Brain.replaceErrors` key, or null when the cause is unknown. */
  reason: Exclude<BrainReplaceProblem, 'failed'> | null;
};

export function rememberReplaceProblem(
  view: CardView,
  result: unknown
): ReplacePartial | null {
  if (view.kind !== 'remember' || !view.replaces) return null;
  if (typeof result !== 'object' || result === null) return null;
  const r = result as { replaced?: unknown; replaceError?: unknown };
  if (r.replaced !== false) return null;
  const key = replaceErrorKey(r.replaceError);
  return { reason: key === 'failed' ? null : key };
}
