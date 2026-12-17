/**
 * The call analysis trial (migration 448, docs/call-trial.md) as its page
 * sees it. Safe for the browser.
 */
import type { CallCoaching, CallInsights } from '@/lib/call-analysis/report';

import type { TrialLine } from './lines';

export type TrialStatus =
  'queued' | 'transcribing' | 'transcribed' | 'analysing' | 'done' | 'failed';

export const VERDICTS = ['good', 'partly', 'poor'] as const;
export type Verdict = (typeof VERDICTS)[number];

/** Why one call failed, or is tried again (call_trial_calls.error). */
export const CALL_ERRORS = [
  'too_large',
  'rejected',
  'rate_limited',
  'unavailable',
  'timeout',
  'unreachable',
  'stopped',
  'bad_answer',
  'no_audio',
  'no_speech',
  'unplayable',
  'interrupted',
  'erased',
] as const;
export type CallError = (typeof CALL_ERRORS)[number];

/** Another try cannot change these: the recording itself is the reason. */
export const FINAL_ERRORS = [
  'erased',
  'unplayable',
  'too_large',
  'no_speech',
] as const satisfies readonly CallError[];

/** Why the whole run stopped: the next call would meet the same. */
export const STOP_REASONS = [
  'no_key',
  'key_refused',
  'no_credit',
  'not_allowed',
  'model_missing',
  'transfer_refused',
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/** One call in the trial: figures only, never its words. */
export interface TrialRow {
  callId: string;
  userId: string;
  status: TrialStatus;
  error: string | null;
  startedAt: string | null;
  direction: string | null;
  talkSeconds: number | null;
  customer: string | null;
  /** As the speech model measured it; null before. */
  audioSeconds: number | null;
  speechMs: number | null;
  speechUsd: number;
  language: string | null;
  speakers: number | null;
  words: number | null;
  analysisMs: number | null;
  analysisUsd: number;
  /** Our team member's score out of 10. */
  score: number | null;
  verdict: Verdict | null;
  /** The recording was deleted, and the words with it. */
  wordsErased: boolean;
}

/** Somebody with recorded calls. */
export interface TrialPerson {
  id: string;
  name: string;
  /** Recorded calls with somebody outside, over the volume's period. */
  calls: number;
  seconds: number;
  /** Their login is switched off or gone. */
  left: boolean;
}

export interface TrialVolume {
  days: number;
  minSeconds: number;
  calls: number;
  seconds: number;
}

export interface TrialOverview {
  key: { saved: boolean; savedAt: string | null };
  people: TrialPerson[];
  volume: TrialVolume;
  rows: TrialRow[];
}

/** What a start would take. */
export interface TrialPreview {
  calls: number;
  seconds: number;
  /** Calls found per person, in the order asked. */
  perPerson: { id: string; calls: number; seconds: number }[];
}

export type StepOutcome =
  /** Nothing to take now; `left` calls are in work or wait for a retry. */
  | { did: 'nothing'; left: number }
  | { did: 'stopped'; reason: StopReason }
  /** `row` is null when the call was erased meanwhile. */
  | { did: 'speech' | 'analysis'; row: TrialRow | null };

/** A call's words, opened by a person (after the access-log row). */
export interface TrialWords {
  lines: TrialLine[];
  /** Which speaker of `lines` is our team member, when it could tell. */
  teamSpeaker: number | null;
  insights: CallInsights | null;
  coaching: CallCoaching | null;
}

/** How many calls per person a start may take. */
export const EACH_OPTIONS = [5, 10, 25, 50] as const;
export const DEFAULT_EACH = 10;
/** The most calls a workspace's trial holds. */
export const TRIAL_MAX_CALLS = 500;
/** Shorter calls say little; longer ones outlast a web request. */
export const MIN_TALK_SECONDS = 60;
export const MAX_TALK_SECONDS = 20 * 60;
/** The period the page counts and projects over. */
export const VOLUME_DAYS = 30;
