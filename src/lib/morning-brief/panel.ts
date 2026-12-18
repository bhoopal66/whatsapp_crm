/**
 * The worklist panel's own rules for the morning brief (453), pure so they
 * can be tested without a DOM: whether the panel shows at all, what a read
 * of the latest brief leaves it with, where the walk-through stands, and
 * which times "Move" accepts.
 */
import type { MorningBriefRow } from './types';

/**
 * `GET /api/morning-brief` answers `{ enabled }` for the active workspace.
 * The panel shows only on a 200 that says the brief is on: a workspace
 * whose admin never switched it on gets no panel and no "Make my brief
 * now", and neither does a failed request.
 */
export function briefEnabled(status: number, body: unknown): boolean {
  return (
    status === 200 &&
    typeof body === 'object' &&
    body !== null &&
    (body as { enabled?: unknown }).enabled === true
  );
}

export type BuildOutcome = 'ok' | 'off' | 'too_often' | 'failed';

/** What `POST /api/morning-brief` answered; 409 means the brief is off. */
export function buildOutcome(status: number): BuildOutcome {
  if (status === 409) return 'off';
  if (status === 429) return 'too_often';
  return status >= 200 && status < 300 ? 'ok' : 'failed';
}

export type BriefLoadState = 'ready' | 'none' | 'failed';

/**
 * What a read of the latest brief leaves the panel with. Finding none (or
 * failing) clears the brief in hand, so a workspace with no brief never
 * shows the one read before.
 */
export function loadedBrief(result: MorningBriefRow | null | 'failed'): {
  row: MorningBriefRow | null;
  state: BriefLoadState;
} {
  if (result === 'failed') return { row: null, state: 'failed' };
  if (result === null) return { row: null, state: 'none' };
  return { row: result, state: 'ready' };
}

/**
 * The walk-through's place in a list that may have shrunk under it (a
 * refresh mid-walk): never past the last item, never before the first.
 */
export function clampIndex(index: number, length: number): number {
  if (length <= 0 || !Number.isFinite(index)) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), length - 1);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `YYYY-MM-DDTHH:mm` on the person's own clock, for a datetime-local field. */
export function localDateTimeValue(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "Move" takes a reminder only to a time after now. */
export function moveTimeOk(value: string, now: Date): boolean {
  if (!value) return false;
  const at = new Date(value).getTime();
  return !Number.isNaN(at) && at > now.getTime();
}
