/**
 * Automatic AI reviews of new agents' calls (migration 413): the shapes
 * the job, the routes and the screen share, and the codes the database
 * keeps. Pure, browser-safe.
 */

/** The sample, as agent_call_reviews_pick takes it (quoted on screen). */
export const AUTO_REVIEWS_PER_DAY = 3;
export const AUTO_REVIEW_MIN_TALK_SECONDS = 60;
export const AUTO_REVIEW_DAYS_BACK = 7;

/** Why the job stopped before the queue was empty: something an admin or
 *  the operator has to put right (settings.paused_reason). */
export const AUTO_REVIEW_PAUSES = [
  // The speech-to-text service: not configured; one that would send the
  // recordings away from our servers; no answer; our key refused; three
  // calls in a row it could not do.
  'speech_not_set_up',
  'speech_not_own',
  'speech_unreachable',
  'speech_refused',
  'speech_failing',
  // The workspace's AI: off; its key refused or unreadable; no balance
  // left; today's spend limit; the transfer rule; three failures in a row.
  'ai_off',
  'ai_key',
  'ai_balance',
  'ai_spend_cap',
  'ai_transfer',
  'ai_failing',
  // Our own database or file storage.
  'internal',
] as const;
export type AutoReviewPause = (typeof AUTO_REVIEW_PAUSES)[number];

/** Why a call was passed over: the next longest takes its place. The last
 *  five are the database's own (agent_call_reviews_claim and _pick). */
export const AUTO_REVIEW_SKIPS = [
  'no_speech',
  'too_few_words',
  'no_conversation',
  'too_large',
  'unreadable',
  'call_gone',
  'call_moved',
  'not_playable',
  'agent_left',
  'expired',
] as const;
export type AutoReviewSkip = (typeof AUTO_REVIEW_SKIPS)[number];

/** Why a call could not be reviewed after three tries. */
export const AUTO_REVIEW_FAILURES = [
  'speech_failed',
  'ai_failed',
  'bad_answer',
  'internal',
  'interrupted',
] as const;
export type AutoReviewFailure = (typeof AUTO_REVIEW_FAILURES)[number];

export type AutoReviewState =
  'queued' | 'working' | 'done' | 'failed' | 'skipped';

/** One line of agent_call_review_overview(). */
export interface AutoReviewAgent {
  user_id: string;
  name: string | null;
  joined_at: string;
  window_ends_at: string;
  reviewed: number;
  /** Out of 10, one decimal; null before the first review. */
  average: number | null;
  /** The same over calls of the last seven days. */
  recent_reviewed: number;
  recent_average: number | null;
  waiting: number;
  /** Of the last 14 days: those that can still be tried again. */
  failed: number;
  /** YYYY-MM-DD, Dubai time. */
  last_call_day: string | null;
}

/** agent_call_review_overview(). */
export interface AutoReviewOverview {
  enabled: boolean;
  /** Owner or admin: may switch it and retry failures. */
  can_manage: boolean;
  last_run_at: string | null;
  paused_reason: string | null;
  paused_since: string | null;
  agents: AutoReviewAgent[];
}

/** One line of agent_call_review_calls(agent). */
export interface AutoReviewCall {
  /** Null when the reader cannot open the call. */
  call_id: string | null;
  started_at: string;
  direction: string;
  talk_seconds: number;
  state: AutoReviewState;
  reason: string | null;
  score: number | null;
  reviewed_at: string | null;
  can_open: boolean;
  /** False once the recording is gone: the report goes with it. */
  has_report: boolean;
  has_recording: boolean;
  /** Kept past the retention period; false for a call they cannot open. */
  legal_hold: boolean;
}

function known<T extends string>(
  values: readonly T[],
  v: string | null
): T | null {
  return v !== null && (values as readonly string[]).includes(v)
    ? (v as T)
    : null;
}

/** A stored code as one we have words for; null for an unknown one. */
export const pauseCode = (v: string | null) => known(AUTO_REVIEW_PAUSES, v);
export const skipCode = (v: string | null) => known(AUTO_REVIEW_SKIPS, v);
export const failureCode = (v: string | null) => known(AUTO_REVIEW_FAILURES, v);
