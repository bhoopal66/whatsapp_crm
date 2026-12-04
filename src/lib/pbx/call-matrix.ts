/**
 * The Call report's data (module 015, migration 340): what every person
 * did, hour by hour or day by day, in one period. Types only, shared by
 * the route (`GET /api/pbx/calls/matrix`) and the screen.
 *
 * The counting rules are pbx_call_stats' (098/119): external calls only
 * (inbound and outbound), filed under `calls.user_id`. A call counts in
 * the hour it STARTED; its talk time counts in the hours it was SPOKEN
 * in, so an hour never claims minutes of the next one.
 */

import type { CallWorkTimes, CallWorkTimesError } from './call-work-times';

export type CallMatrixView = 'day' | 'week' | 'month' | 'custom';
/** `hour` for day and week, `day` for month and custom. */
export type CallMatrixBucket = 'hour' | 'day';
/** Whose calls these are: an admin's or call reviewer's workspace, a team
 *  leader's people (and themselves), anyone else's own. */
export type CallMatrixScope = 'workspace' | 'team' | 'self';

export interface CallMatrixFigures {
  /** Outgoing calls. */
  made: number;
  /** Outgoing calls somebody answered. */
  connected: number;
  /** Incoming calls. */
  inbound: number;
  /** Incoming calls answered. */
  answered: number;
  /** Incoming calls missed. */
  missed: number;
  talkSeconds: number;
  /** Calls with talk time, for the average. */
  talkCalls: number;
  longestSeconds: number;
  /** Different outside numbers. */
  uniqueNumbers: number;
  /** Start of the first and last call of the period (ISO), or null. */
  firstAt: string | null;
  lastAt: string | null;
}

export interface CallMatrixTeam {
  id: string;
  name: string;
  leaderUserId: string | null;
  leaderName: string | null;
}

export interface CallMatrixPerson {
  userId: string;
  name: string | null;
  extension: string | null;
  /** The team they are in, else the only one they lead; null for none. */
  teamId: string | null;
  /** Deactivated, or no longer in the workspace. */
  left: boolean;
  figures: CallMatrixFigures;
  previous: CallMatrixFigures;
}

/** One person's calls in one bucket; buckets with nothing are absent. */
export interface CallMatrixCell {
  /** Index into `people`; -1: calls filed under nobody. */
  p: number;
  /** Index into `range.days`. */
  d: number;
  /** 0–23 in the range's zone; null when the bucket is a day. */
  h: number | null;
  made: number;
  connected: number;
  inbound: number;
  answered: number;
  missed: number;
  talkSeconds: number;
}

export interface CallMatrixRange {
  view: CallMatrixView;
  /** Inclusive start and exclusive end (ISO). */
  from: string;
  to: string;
  timeZone: string;
  /** Every local day of the range, YYYY-MM-DD. */
  days: string[];
  bucket: CallMatrixBucket;
  /** Today in the zone. */
  today: string;
  /** The range includes now: figures still grow. */
  running: boolean;
  /** What `previous` compares with (like with like when running). */
  previousFrom: string;
  previousTo: string;
}

export interface CallMatrix {
  scope: CallMatrixScope;
  range: CallMatrixRange;
  /** Scope workspace: every team; team: the led ones; self: none. */
  teams: CallMatrixTeam[];
  /** Sorted by name. Everyone in scope with an extension, or calls in
   *  either period. */
  people: CallMatrixPerson[];
  /** Calls filed under nobody; only in scope workspace. */
  unassigned: {
    figures: CallMatrixFigures;
    previous: CallMatrixFigures;
  } | null;
  cells: CallMatrixCell[];
  /**
   * First and last calls per person and day (migration 397), which the
   * route reads beside the matrix: pbx_call_work_times, not
   * pbx_call_matrix. Null with `workTimesError` saying why; both absent
   * in an answer from before 397.
   */
  workTimes?: CallWorkTimes | null;
  workTimesError?: CallWorkTimesError | null;
}

export const EMPTY_FIGURES: CallMatrixFigures = {
  made: 0,
  connected: 0,
  inbound: 0,
  answered: 0,
  missed: 0,
  talkSeconds: 0,
  talkCalls: 0,
  longestSeconds: 0,
  uniqueNumbers: 0,
  firstAt: null,
  lastAt: null,
};
