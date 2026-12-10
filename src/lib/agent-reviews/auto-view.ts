/**
 * What the automatic call reviews (413) show and when: the decisions of
 * components/agent-reviews/auto-reviews-panel.tsx. Pure, browser-safe.
 */
import type { AiProvider } from '@/lib/ai/types';
import type { CallCoaching } from '@/lib/call-analysis/report';

import {
  type AutoReviewAgent,
  type AutoReviewCall,
  type AutoReviewFailure,
  type AutoReviewOverview,
  type AutoReviewPause,
  type AutoReviewSkip,
  failureCode,
  pauseCode,
  skipCode,
} from './auto-types';
import { NEW_AGENT_DAYS } from './types';

/** GET /api/agent-reviews/auto. */
export interface AutoReviewAnswer {
  /** Null: this person sees nobody's scores. */
  overview: AutoReviewOverview | null;
  /** What has to be put right first; only for someone who can manage. */
  blocked: AutoReviewPause | null;
  provider: AiProvider | null;
}

export type AutoReviewStatus =
  | { kind: 'off'; canManage: boolean; blocked: AutoReviewPause | null }
  | { kind: 'paused'; reason: AutoReviewPause; since: string | null }
  | { kind: 'starting' }
  | { kind: 'stalled'; since: string }
  | { kind: 'running'; at: string };

/** The job looks every few minutes; an hour of silence is not a delay. */
export const STALLED_AFTER_MS = 60 * 60_000;

export function autoReviewStatus(
  o: Pick<
    AutoReviewOverview,
    'enabled' | 'can_manage' | 'last_run_at' | 'paused_reason' | 'paused_since'
  >,
  blocked: AutoReviewPause | null,
  nowMs: number
): AutoReviewStatus {
  if (!o.enabled)
    return {
      kind: 'off',
      canManage: o.can_manage,
      blocked: o.can_manage ? blocked : null,
    };
  if (o.last_run_at === null)
    return blocked
      ? { kind: 'paused', reason: blocked, since: null }
      : { kind: 'starting' };
  // Before the reason: a job that no longer runs cannot go on by itself.
  if (nowMs - Date.parse(o.last_run_at) > STALLED_AFTER_MS)
    return { kind: 'stalled', since: o.last_run_at };
  if (o.paused_reason !== null)
    return {
      kind: 'paused',
      // A code from a newer job than this screen: still say it stopped.
      reason: pauseCode(o.paused_reason) ?? 'internal',
      since: o.paused_since,
    };
  return { kind: 'running', at: o.last_run_at };
}

/** The overview right after the switch was saved, until it is read
 *  again: agent_call_review_set_enabled clears the last run too. */
export function afterSwitch(
  o: AutoReviewOverview,
  enabled: boolean
): AutoReviewOverview {
  return {
    ...o,
    enabled,
    last_run_at: null,
    paused_reason: null,
    paused_since: null,
  };
}

export function queueTotals(agents: AutoReviewAgent[]): {
  waiting: number;
  failed: number;
} {
  return {
    waiting: agents.reduce((n, a) => n + a.waiting, 0),
    failed: agents.reduce((n, a) => n + a.failed, 0),
  };
}

/** Who needs help first: the lowest average, then those without one. */
export function sortAgents(agents: AutoReviewAgent[]): AutoReviewAgent[] {
  const byName = (a: AutoReviewAgent, b: AutoReviewAgent) =>
    (a.name ?? '').localeCompare(b.name ?? '');
  return [...agents].sort((a, b) => {
    if (a.average === null || b.average === null)
      return a.average === b.average
        ? byName(a, b)
        : a.average === null
          ? 1
          : -1;
    return a.average - b.average || byName(a, b);
  });
}

const DAY_MS = 86_400_000;
/** Dubai is four hours ahead all year: no summer time. */
const DUBAI_OFFSET_MS = 4 * 3_600_000;
const dubaiDay = (ms: number) => Math.floor((ms + DUBAI_OFFSET_MS) / DAY_MS);

/**
 * Which of their first 30 days an agent is on, counted as people count
 * (the day they joined is day 1), or null once those are over. The window
 * ends at the hour they joined, so its last hours fall on a 31st date:
 * still day 30.
 */
export function dayOfWindow(
  a: Pick<AutoReviewAgent, 'joined_at' | 'window_ends_at'>,
  nowMs: number
): number | null {
  if (nowMs >= Date.parse(a.window_ends_at)) return null;
  const day = dubaiDay(nowMs) - dubaiDay(Date.parse(a.joined_at)) + 1;
  return Math.min(NEW_AGENT_DAYS, Math.max(1, day));
}

export type CallOutcome =
  | { kind: 'score'; score: number | null }
  | { kind: 'queued' }
  | { kind: 'working' }
  | { kind: 'failed'; reason: AutoReviewFailure | null }
  | { kind: 'skipped'; reason: AutoReviewSkip | null };

/** What a call's line says; a null reason is one we have no words for. */
export function callOutcome(
  c: Pick<AutoReviewCall, 'state' | 'reason' | 'score'>
): CallOutcome {
  switch (c.state) {
    case 'done':
      return { kind: 'score', score: c.score };
    case 'failed':
      return { kind: 'failed', reason: failureCode(c.reason) };
    case 'skipped':
      return { kind: 'skipped', reason: skipCode(c.reason) };
    case 'queued':
    case 'working':
      return { kind: c.state };
  }
}

/** The opened report's score when it is not the one the average counts:
 *  someone analysed the call again since. */
export function laterScore(
  coaching: Pick<CallCoaching, 'score'> | null,
  score: number | null
): number | null {
  return coaching && score !== null && coaching.score !== score
    ? coaching.score
    : null;
}

/** "7 / 10"; an average keeps its decimal: "7.0 / 10". */
export const outOfTen = (n: number | null, decimals = 0) =>
  n === null ? '—' : `${n.toFixed(decimals)} / 10`;

export const AUTO_RELOAD_MS = 60_000;

/** Whether the screen reads again now: only while reviews are on and
 *  someone can see it. */
export const reloadDue = (s: {
  enabled: boolean;
  visible: boolean;
  askedAt: number;
  nowMs: number;
}) => s.enabled && s.visible && s.nowMs - s.askedAt >= AUTO_RELOAD_MS;

// Days are Dubai days in the job, so every time here is Dubai time too,
// wherever the reader's computer is.
const dubai =
  (o: Intl.DateTimeFormatOptions) => (iso: string, locale: string) =>
    new Intl.DateTimeFormat(locale, { ...o, timeZone: 'Asia/Dubai' }).format(
      new Date(iso)
    );
export const dubaiDate = dubai({ dateStyle: 'medium' });
export const dubaiDateTime = dubai({ dateStyle: 'medium', timeStyle: 'short' });
export const dubaiCallTime = dubai({
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
});
