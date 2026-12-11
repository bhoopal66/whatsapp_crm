/**
 * The job behind automatic AI reviews of new agents' calls (migration
 * 413). What it promises:
 *   - a recording goes only to a speech service on our own network
 *     (readAutoReviewSetup gives it no other);
 *   - the AI gets only masked text (buildCallAnalysisPrompt), with no name,
 *     number or id;
 *   - it logs codes and counts, never a word of a call, a storage path, a
 *     call id or what a service answered.
 * It reads a transcript without a call_access_log row: that log says which
 * person read a call, and no person sees the text here.
 *
 * The queue and its rules live in the database (agent_call_reviews_*). A
 * call loses a try only for trouble that may be its own; while a service
 * is down or refuses us, the try is given back and the workspace waits.
 * When the app is told to stop, the call in hand goes back as it was: the
 * site is down until this run has ended (shutdownSignal).
 * Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { workspaceDefaultLocale, type Locale } from '@/i18n/locales';
import type { loadAiConfig } from '@/lib/ai/config';
import { AI_SPEND_CAP_CODE } from '@/lib/ai/provider-call';
import { AiError, type AiConfig } from '@/lib/ai/types';
import { buildCallAnalysisPrompt } from '@/lib/call-analysis/prompt';
import { parseCallAnalysis } from '@/lib/call-analysis/report';
import { runAnalysisModel } from '@/lib/call-analysis/run-model';
import { saveCallAnalysis } from '@/lib/call-analysis/store';
import { dubaiDay } from '@/lib/case-files/day';
import {
  serviceAnswers,
  TRANSCRIBE_MAX_BYTES,
  transcribeRecording,
  type TranscribeConfig,
} from '@/lib/pbx/transcribe';
import { TRANSFER_REFUSED_CODE } from '@/lib/privacy/ai-transfer';

import { readAutoReviewSetup } from './auto-setup';
import type {
  AutoReviewFailure,
  AutoReviewPause,
  AutoReviewSkip,
  AutoReviewState,
} from './auto-types';

const MINUTE = 60_000;
/** No call is started once the run is this old, all workspaces together. */
const RUN_LIMIT_MS = 10 * MINUTE;
const RETRY_MINUTES = 30;
/** Failures of one step in a row that stop a workspace's run. */
const IN_A_ROW = 3;
/** A 'working' transcript younger than this is being written by the phone
 *  system's step; an older one was interrupted (dueCandidates). */
const TRANSCRIPT_BUSY_MS = 30 * MINUTE;
/** Less than this is a greeting, not a conversation to score. */
const MIN_TRANSCRIPT_CHARS = 200;
const AI_TIMEOUT_MS = 120_000;

export interface AutoReviewRun {
  done: number;
  skipped: number;
  /** Put back in the queue. */
  retried: number;
  failed: number;
  /** Why a workspace stopped early, one entry each. */
  paused: AutoReviewPause[];
}

export interface AutoReviewDeps {
  db: SupabaseClient;
  now?: () => number;
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  loadConfig?: typeof loadAiConfig;
  runModel?: typeof runAnalysisModel;
  locale?: Locale;
  /** Aborted when the app is told to stop. */
  signal?: AbortSignal;
}

/** agent_call_reviews_claim()'s answer. */
interface ClaimedCall {
  call_id: string;
  /** This try's number, from 1. */
  attempts: number;
  direction: string;
  started_at: string;
  talk_seconds: number;
  storage_path: string;
  bytes: number | null;
  transcript_status: 'working' | 'done' | 'failed' | null;
  transcript_attempts: number;
  transcript_updated_at: string | null;
  report_score: number | null;
}

/** What becomes of one call, and whether the workspace's run goes on. */
type Verdict =
  | { outcome: 'done'; score: number }
  | { outcome: 'skipped'; reason: AutoReviewSkip }
  | {
      outcome: 'retry';
      reason: AutoReviewFailure;
      minutes: number;
      refund: boolean;
      stop: AutoReviewPause | null;
    };

const skip = (reason: AutoReviewSkip): Verdict => ({
  outcome: 'skipped',
  reason,
});

/** Trouble that is not this call's: the try is given back, the run stops,
 *  and the next run starts with this call. */
const pause = (reason: AutoReviewFailure, stop: AutoReviewPause): Verdict => ({
  outcome: 'retry',
  reason,
  minutes: 0,
  refund: true,
  stop,
});

/** The app is stopping: the next run starts with this call. */
const STOPPED: Verdict = {
  outcome: 'retry',
  reason: 'interrupted',
  minutes: 0,
  refund: true,
  stop: null,
};

type Step = 'speech' | 'ai' | 'storage' | 'database';

/**
 * Failures in a row, per step. Storage and the database are counted apart,
 * so a download that works does not hide a save that never does, and added
 * up, since both are ours.
 */
class Streaks {
  private readonly n: Record<Step, number> = {
    speech: 0,
    ai: 0,
    storage: 0,
    database: 0,
  };

  worked(step: Step): void {
    this.n[step] = 0;
  }

  /** A try that counts: later each time, and a stop at the third in a row. */
  failed(step: Step, call: ClaimedCall, reason: AutoReviewFailure): Verdict {
    this.n[step] += 1;
    const { speech, ai, storage, database } = this.n;
    const stop =
      step === 'speech'
        ? speech >= IN_A_ROW && 'speech_failing'
        : step === 'ai'
          ? ai >= IN_A_ROW && 'ai_failing'
          : storage + database >= IN_A_ROW && 'internal';
    return {
      outcome: 'retry',
      reason,
      minutes: RETRY_MINUTES * call.attempts,
      refund: false,
      stop: stop || null,
    };
  }
}

/** An error as it may be logged: its code or its kind, never its words. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^\w{1,40}$/.test(code)) return code;
  return err instanceof Error ? err.name : 'error';
}

/** A failed database call, carrying only what may be logged. */
class DbError extends Error {
  readonly code: string;
  constructor(what: string, err: unknown) {
    super(`${what} failed`);
    this.name = 'DbError';
    this.code = errorCode(err);
  }
}

async function rpc<T>(
  db: SupabaseClient,
  fn: string,
  args: Record<string, unknown>
): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new DbError(fn, error);
  return data as T;
}

export async function runAutoReviews(
  deps: AutoReviewDeps
): Promise<AutoReviewRun> {
  const { db, now = Date.now } = deps;
  const run: AutoReviewRun = {
    done: 0,
    skipped: 0,
    retried: 0,
    failed: 0,
    paused: [],
  };
  const startedAt = now();
  const outOfTime = () =>
    deps.signal?.aborted || now() - startedAt >= RUN_LIMIT_MS;

  const { data, error } = await db
    .from('agent_call_review_settings')
    .select('account_id, paused_reason')
    .eq('enabled', true)
    .order('last_run_at', { ascending: true, nullsFirst: true });
  if (error) {
    // Before 413 there is no table, so nothing is switched on.
    if (error.code === 'PGRST205' || error.code === '42P01') return run;
    throw new DbError('agent_call_review_settings', error);
  }

  for (const { account_id: accountId, paused_reason: last } of (data ??
    []) as Array<{ account_id: string; paused_reason: string | null }>) {
    // A workspace not reached keeps its last_run_at: it is first next time.
    if (outOfTime()) break;
    let paused: AutoReviewPause | null;
    const doneBefore = run.done;
    try {
      paused = await reviewWorkspace(deps, accountId, run, outOfTime);
      if (!paused && run.done === doneBefore) {
        // Told to stop: what the run before this one noted may still hold.
        if (deps.signal?.aborted) break;
        paused = await stillFailing(db, accountId, last);
      }
    } catch (err) {
      console.error('[auto-reviews] workspace stopped:', errorCode(err));
      paused = 'internal';
    }
    if (paused) run.paused.push(paused);
    try {
      await rpc(db, 'agent_call_reviews_note_run', {
        p_account: accountId,
        p_paused: paused,
      });
    } catch (err) {
      console.error('[auto-reviews] note_run failed:', errorCode(err));
    }
  }
  return run;
}

/**
 * Three failures in a row stop a run, and those calls then wait half an
 * hour or more: the runs in between have little or nothing to do. Until a
 * call gets through, or none is left to try again, the reason still holds;
 * without this the screen said "running" while nothing worked.
 */
async function stillFailing(
  db: SupabaseClient,
  accountId: string,
  last: string | null
): Promise<AutoReviewPause | null> {
  if (last !== 'speech_failing' && last !== 'ai_failing' && last !== 'internal')
    return null;
  const { count, error } = await db
    .from('agent_call_reviews')
    .select('call_id', { count: 'exact', head: true })
    .eq('account_id', accountId)
    .eq('state', 'queued')
    .gt('attempts', 0);
  if (error) throw new DbError('agent_call_reviews', error);
  return count ? last : null;
}

/** Throws when the queue itself does not answer; a call in hand then keeps
 *  its claim until it runs out. */
async function reviewWorkspace(
  deps: AutoReviewDeps,
  accountId: string,
  run: AutoReviewRun,
  outOfTime: () => boolean
): Promise<AutoReviewPause | null> {
  const { db, now = Date.now } = deps;
  const setup = await readAutoReviewSetup(db, accountId, {
    env: deps.env,
    loadConfig: deps.loadConfig,
  });
  if (setup.blocked) return setup.blocked;

  const at = () => new Date(now()).toISOString();
  const pick = () =>
    rpc<number>(db, 'agent_call_reviews_pick', {
      p_account: accountId,
      p_now: at(),
    });
  const streaks = new Streaks();
  let skippedSincePick = false;
  await pick();
  while (!outOfTime()) {
    const claimId = crypto.randomUUID();
    const call = await rpc<ClaimedCall | null>(db, 'agent_call_reviews_claim', {
      p_account: accountId,
      p_claim: claimId,
      p_now: at(),
    });
    if (!call) {
      // The next longest call takes a skipped one's place.
      if (!skippedSincePick) return null;
      skippedSincePick = false;
      if ((await pick()) > 0) continue;
      return null;
    }

    let verdict: Verdict;
    try {
      verdict = await reviewCall(
        deps,
        { accountId, speech: setup.speech, ai: setup.ai },
        call,
        streaks
      );
    } catch (err) {
      console.error('[auto-reviews] review failed:', errorCode(err));
      verdict = streaks.failed('database', call, 'internal');
    }

    const retry = verdict.outcome === 'retry' ? verdict : null;
    const state = await rpc<AutoReviewState | null>(
      db,
      'agent_call_reviews_finish',
      {
        p_call: call.call_id,
        p_claim: claimId,
        p_outcome: verdict.outcome,
        p_score: verdict.outcome === 'done' ? verdict.score : null,
        p_reason: verdict.outcome === 'done' ? null : verdict.reason,
        p_retry_minutes: retry?.minutes ?? 0,
        p_refund: retry?.refund ?? false,
      }
    );
    // Null: the claim ran out and another run has the call.
    if (state === 'done') run.done += 1;
    else if (state === 'failed') run.failed += 1;
    else if (state === 'queued') run.retried += 1;
    else if (state === 'skipped') {
      run.skipped += 1;
      skippedSincePick = true;
    }
    if (retry?.stop) return retry.stop;
  }
  return null;
}

async function reviewCall(
  deps: AutoReviewDeps,
  workspace: { accountId: string; speech: TranscribeConfig; ai: AiConfig },
  call: ClaimedCall,
  streaks: Streaks
): Promise<Verdict> {
  const { db, signal } = deps;
  const { accountId, ai } = workspace;
  // Someone had it analysed already: the same scale, nothing to pay twice.
  if (call.report_score !== null)
    return { outcome: 'done', score: call.report_score };

  if (call.transcript_status !== 'done') {
    const stopped = await writeDown(deps, workspace, call, streaks);
    if (stopped) return stopped;
  }

  // Not readTranscriptText: it answers null for a database error too, and
  // that would pass the call over for good.
  const { data, error } = await db
    .from('call_transcripts')
    .select('status, body')
    .eq('call_id', call.call_id)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw new DbError('call_transcripts', error);
  const saved = data as { status: string; body: string | null } | null;
  if (saved?.status !== 'done' || !saved.body) return skip('call_gone');
  const transcript = saved.body.trim();
  if (transcript.length < MIN_TRANSCRIPT_CHARS) return skip('too_few_words');

  const locale = deps.locale ?? workspaceDefaultLocale();
  const { systemPrompt, messages } = buildCallAnalysisPrompt({
    facts: {
      direction: call.direction,
      day: dubaiDay(new Date(call.started_at)),
      talkSeconds: call.talk_seconds,
    },
    transcript,
    locale,
  });
  if (signal?.aborted) return STOPPED;
  let answer: string | null;
  try {
    answer = await unlessStopped(
      (deps.runModel ?? runAnalysisModel)(
        ai,
        systemPrompt,
        messages,
        accountId,
        { use: 'call_review', timeoutMs: AI_TIMEOUT_MS }
      ),
      signal
    );
  } catch (err) {
    if (!(err instanceof AiError)) throw err;
    const stop = aiPause(err);
    return stop
      ? pause('ai_failed', stop)
      : streaks.failed('ai', call, 'ai_failed');
  }
  if (answer === null) return STOPPED;
  const analysis = parseCallAnalysis(answer);
  if (!analysis) return streaks.failed('ai', call, 'bad_answer');
  streaks.worked('ai');
  if (!analysis.coaching) return skip('no_conversation');

  const { result } = await saveCallAnalysis(db, {
    callId: call.call_id,
    accountId,
    userId: null,
    analysis,
    locale,
    model: ai.model,
  });
  if (result === 'failed') return streaks.failed('database', call, 'internal');
  streaks.worked('database');
  if (result === 'no_transcript') return skip('call_gone');
  return { outcome: 'done', score: analysis.coaching.score };
}

/** What `work` comes to, or null once told to stop: the answer is then
 *  lost, and the next run asks again. */
async function unlessStopped<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T | null> {
  if (!signal) return work;
  let stop = () => {};
  const stopped = new Promise<null>((resolve) => {
    stop = () => resolve(null);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** Has the recording written down; null once its text is saved. */
async function writeDown(
  deps: AutoReviewDeps,
  workspace: { accountId: string; speech: TranscribeConfig },
  call: ClaimedCall,
  streaks: Streaks
): Promise<Verdict | null> {
  const { db, fetcher, signal, now = Date.now } = deps;
  if (
    call.transcript_status === 'working' &&
    call.transcript_updated_at !== null &&
    now() - Date.parse(call.transcript_updated_at) < TRANSCRIPT_BUSY_MS
  )
    return {
      outcome: 'retry',
      reason: 'speech_failed',
      minutes: RETRY_MINUTES,
      refund: true,
      stop: null,
    };
  if (call.bytes !== null && call.bytes > TRANSCRIBE_MAX_BYTES)
    return skip('too_large');
  if (!(await serviceAnswers(workspace.speech, { fetcher, signal })))
    return signal?.aborted
      ? STOPPED
      : pause('speech_failed', 'speech_unreachable');

  const result = await transcribeRecording(
    db,
    workspace.speech,
    {
      callId: call.call_id,
      accountId: workspace.accountId,
      storagePath: call.storage_path,
      bytes: call.bytes,
      attempts: call.transcript_attempts,
    },
    {
      timeoutMs: () => speechTimeoutMs(call.talk_seconds),
      fetcher,
      signal,
    }
  );
  if (!result.ok && result.code === 'gone')
    return result.retry
      ? streaks.failed('database', call, 'internal')
      : skip('call_gone');
  if (!result.ok && result.code === 'no_audio')
    return streaks.failed('storage', call, 'internal');
  streaks.worked('storage');
  if (result.ok) {
    streaks.worked('speech');
    return null;
  }
  switch (result.code) {
    case 'stopped':
      return STOPPED;
    case 'unreachable':
    case 'unavailable':
      return pause('speech_failed', 'speech_unreachable');
    case 'refused':
      return pause('speech_failed', 'speech_refused');
    case 'empty':
      // The service did its work: there was nothing to hear.
      streaks.worked('speech');
      return skip('no_speech');
    case 'too_large':
      return skip('too_large');
    case 'rejected':
      if (!result.retry) return skip('unreadable');
  }
  return streaks.failed('speech', call, 'speech_failed');
}

/** Long enough for a slow machine, and under the 30 minutes after which
 *  the phone system's step takes a 'working' transcript for interrupted. */
function speechTimeoutMs(talkSeconds: number): number {
  return Math.min(
    25 * MINUTE,
    Math.max(3 * MINUTE, talkSeconds * 1_500 + 2 * MINUTE)
  );
}

/** The AI failures no other call would escape; null for any other. */
function aiPause(err: AiError): AutoReviewPause | null {
  if (err.code === AI_SPEND_CAP_CODE) return 'ai_spend_cap';
  if (err.code === TRANSFER_REFUSED_CODE) return 'ai_transfer';
  if (err.upstreamStatus === 402) return 'ai_balance';
  if (
    err.code === 'invalid_key' ||
    err.code === 'key_decrypt_failed' ||
    err.upstreamStatus === 401 ||
    err.upstreamStatus === 403
  )
    return 'ai_key';
  return null;
}
