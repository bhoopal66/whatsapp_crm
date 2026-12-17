/**
 * One step of the call analysis trial (docs/call-trial.md): a recording
 * written down by Together's speech model, or a text read by its chat
 * model. The page asks for step after step while it is open, so nothing
 * runs without an admin, and each step ends inside one web request.
 *
 * `call_trial_claim` gives each piece of work to one caller. What the step
 * came to is saved only while the call is still this step's: an erasure of
 * the recording (its trigger gives the call up) or a later claim makes the
 * save match nothing, so no word outlives its recording.
 *
 * Money: every answer Together bills for is added to the call's cost, also
 * one that could not be used. A failure of the account (a refused key, no
 * credit) gives the call back untouched and stops the run.
 *
 * The workspace's AI transfer rule is asked before anything leaves
 * (assertAiTransfer, destination 'together').
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { AiError } from '@/lib/ai/types';
import { parseCallAnalysis } from '@/lib/call-analysis/report';
import { dubaiDay } from '@/lib/case-files/day';
import { RECORDING_BUCKET } from '@/lib/pbx/recordings';
import { assertAiTransfer, promptSize } from '@/lib/privacy/ai-transfer';
import type { Locale } from '@/i18n/locales';

import { readLines } from './lines';
import {
  ANALYSIS_MODEL,
  analysisCostUsd,
  SPEECH_MODEL,
  speechCostUsd,
} from './prices';
import { buildTrialPrompt, readTeamSpeaker } from './prompt';
import { ROW_COLUMNS, toTrialRow } from './rows';
import { loadTrialKey } from './settings';
import {
  ACCOUNT_FAILURES,
  askTogether,
  transcribeWithTogether,
  type TogetherFailure,
} from './together';
import type { CallError, StepOutcome, StopReason, TrialRow } from './types';

/** Cloudflare gives up on a request after 100 s. */
export const STEP_BUDGET_MS = 88_000;
export const MAX_TRIES = 3;
/** Wait before the next try of a call, times the tries so far. */
const RETRY_AFTER_MS = 20_000;

/** Failures another try may get past. */
const WORTH_A_RETRY: ReadonlySet<CallError> = new Set([
  'rate_limited',
  'unavailable',
  'timeout',
  'unreachable',
  'stopped',
  'bad_answer',
  'no_audio',
]);

export interface StepInput {
  db: SupabaseClient;
  accountId: string;
  /** The language the analysis is written in. */
  locale: Locale;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  transferCheck?: Parameters<typeof assertAiTransfer>[4];
  now?: () => number;
}

interface Claim {
  call_id: string;
  stage: 'speech' | 'analysis';
  attempts: number;
}

interface Step extends StepInput {
  key: string;
  claim: Claim;
  deadline: number;
  clock: () => number;
}

type Patch = Record<string, unknown>;

/** Saves, and once more when that fails: what was not saved would be sent,
 *  and billed, a second time. Null when no row matched. */
async function twice(
  save: () => PromiseLike<{ data: unknown; error: unknown }>
): Promise<TrialRow | null> {
  let { data, error } = await save();
  if (error) ({ data, error } = await save());
  if (error) throw error;
  return data ? toTrialRow(data) : null;
}

/** Saves what the step came to, if the call is still this step's. */
const settle = (s: Step, patch: Patch): Promise<TrialRow | null> =>
  twice(() =>
    s.db
      .from('call_trial_calls')
      .update({ claimed_at: null, ...patch })
      .eq('call_id', s.claim.call_id)
      .eq('account_id', s.accountId)
      .eq('status', s.claim.stage === 'speech' ? 'transcribing' : 'analysing')
      .eq('attempts', s.claim.attempts)
      .select(ROW_COLUMNS)
      .maybeSingle()
  );

/** As `settle`, after an answer Together bills for: when the recording was
 *  erased meanwhile its words are dropped, but what they cost is kept. */
async function settleBilled(
  s: Step,
  figures: Patch,
  rest: Patch
): Promise<TrialRow | null> {
  const row = await settle(s, { ...figures, ...rest });
  if (row || Object.keys(figures).length === 0) return row;
  return twice(() =>
    s.db
      .from('call_trial_calls')
      .update(figures)
      .eq('call_id', s.claim.call_id)
      .eq('account_id', s.accountId)
      .eq('status', 'failed')
      .eq('error', 'erased')
      .eq('attempts', s.claim.attempts)
      .select(ROW_COLUMNS)
      .maybeSingle()
  );
}

const before = (s: Step) =>
  s.claim.stage === 'speech' ? 'queued' : 'transcribed';

/** One call's trouble: tried again later, or given up. */
async function failed(
  s: Step,
  code: CallError,
  figures: Patch = {}
): Promise<StepOutcome> {
  const again = WORTH_A_RETRY.has(code) && s.claim.attempts < MAX_TRIES;
  const now = s.clock();
  const row = await settleBilled(
    s,
    figures,
    again
      ? {
          status: before(s),
          error: code,
          next_try_at: new Date(
            now + RETRY_AFTER_MS * s.claim.attempts
          ).toISOString(),
        }
      : {
          status: 'failed',
          error: code,
          finished_at: new Date(now).toISOString(),
        }
  );
  return { did: s.claim.stage, row };
}

/** The account's trouble: the call goes back as it was, the run stops. */
async function stopped(s: Step, reason: StopReason): Promise<StepOutcome> {
  await settle(s, { status: before(s), attempts: s.claim.attempts - 1 });
  return { did: 'stopped', reason };
}

const isAccountFailure = (
  code: TogetherFailure
): code is (typeof ACCOUNT_FAILURES)[number] =>
  (ACCOUNT_FAILURES as readonly string[]).includes(code);

/** Asks the workspace's transfer rule; false when it refuses. */
async function mayLeave(
  s: Step,
  purpose: string,
  model: string,
  size: number
): Promise<boolean> {
  try {
    await assertAiTransfer(
      { accountId: s.accountId, provider: 'together' },
      purpose,
      model,
      size,
      s.transferCheck
    );
    return true;
  } catch (err) {
    if (err instanceof AiError) return false;
    throw err;
  }
}

async function writeDown(s: Step): Promise<StepOutcome> {
  const { data: playable, error: playError } = await s.db.rpc(
    'pbx_recording_playable',
    { p_call_id: s.claim.call_id }
  );
  if (playError) throw playError;
  if (playable !== true) return failed(s, 'unplayable');

  const { data, error } = await s.db
    .from('call_recordings')
    .select('storage_path, bytes')
    .eq('call_id', s.claim.call_id)
    .eq('account_id', s.accountId)
    .is('erased_at', null)
    .maybeSingle();
  if (error) throw error;
  const recording = data as {
    storage_path: string;
    bytes: number | null;
  } | null;
  if (!recording) return failed(s, 'unplayable');

  if (
    !(await mayLeave(
      s,
      'call_trial_speech',
      SPEECH_MODEL,
      recording.bytes ?? 0
    ))
  )
    return stopped(s, 'transfer_refused');

  let audio: Blob | null = null;
  try {
    const file = await s.db.storage
      .from(RECORDING_BUCKET)
      .download(
        recording.storage_path,
        {},
        { signal: AbortSignal.timeout(30_000) }
      );
    audio = file.data;
  } catch {
    // Storage's client throws when the file itself breaks off.
  }
  if (!audio || audio.size === 0) return failed(s, 'no_audio');

  const sentAt = s.clock();
  const res = await transcribeWithTogether(s.key, audio, {
    timeoutMs: s.deadline - sentAt,
    signal: s.signal,
    fetcher: s.fetcher,
  });
  if (!res.ok)
    return isAccountFailure(res.code)
      ? stopped(s, res.code)
      : failed(s, res.code);
  const text = res.value;
  const figures: Patch = {
    speech_model: SPEECH_MODEL,
    audio_seconds: text.seconds,
    speech_ms: s.clock() - sentAt,
    speech_cost_usd: speechCostUsd(text.seconds),
    language: text.language,
    speakers: text.speakers,
    word_count: text.words,
  };
  if (text.words === 0) return failed(s, 'no_speech', figures);
  return {
    did: 'speech',
    row: await settleBilled(s, figures, {
      status: 'transcribed',
      attempts: 0,
      lines: text.lines,
    }),
  };
}

async function analyse(s: Step): Promise<StepOutcome> {
  const { data, error } = await s.db
    .from('call_trial_calls')
    .select(
      'lines, prompt_tokens, completion_tokens, call:calls!call_trial_calls_call_fkey(direction, started_at, talk_seconds)'
    )
    .eq('call_id', s.claim.call_id)
    .eq('account_id', s.accountId)
    .maybeSingle();
  if (error) throw error;
  const saved = data as unknown as {
    lines: unknown;
    prompt_tokens: number;
    completion_tokens: number;
    call: {
      direction: string;
      started_at: string;
      talk_seconds: number | null;
    } | null;
  } | null;
  const lines = readLines(saved?.lines);
  if (!saved || !saved.call || lines.length === 0) return failed(s, 'erased');

  const prompt = buildTrialPrompt({
    facts: {
      direction: saved.call.direction,
      day: dubaiDay(new Date(saved.call.started_at)),
      talkSeconds: saved.call.talk_seconds,
    },
    lines,
    locale: s.locale,
  });
  if (
    !(await mayLeave(
      s,
      'call_trial_analysis',
      ANALYSIS_MODEL,
      promptSize(prompt.systemPrompt, prompt.messages)
    ))
  )
    return stopped(s, 'transfer_refused');

  const askedAt = s.clock();
  const res = await askTogether(s.key, prompt.systemPrompt, prompt.messages, {
    timeoutMs: s.deadline - askedAt,
    signal: s.signal,
    fetcher: s.fetcher,
  });
  if (!res.ok)
    return isAccountFailure(res.code)
      ? stopped(s, res.code)
      : failed(s, res.code);
  const answer = res.value;
  const promptTokens = saved.prompt_tokens + answer.promptTokens;
  const completionTokens = saved.completion_tokens + answer.completionTokens;
  const figures: Patch = {
    analysis_model: ANALYSIS_MODEL,
    analysis_ms: s.clock() - askedAt,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    analysis_cost_usd: analysisCostUsd(promptTokens, completionTokens),
  };
  const analysis = parseCallAnalysis(answer.text);
  if (!analysis) return failed(s, 'bad_answer', figures);
  return {
    did: 'analysis',
    row: await settleBilled(s, figures, {
      status: 'done',
      insights: analysis.insights,
      coaching: analysis.coaching,
      agent_score: analysis.coaching?.score ?? null,
      agent_speaker: readTeamSpeaker(answer.text, lines),
      finished_at: new Date(s.clock()).toISOString(),
    }),
  };
}

/** Calls still in work or waiting, after a claim found nothing to take. */
async function left(db: SupabaseClient, accountId: string): Promise<number> {
  const { count, error } = await db
    .from('call_trial_calls')
    .select('call_id', { count: 'exact', head: true })
    .eq('account_id', accountId)
    .in('status', ['queued', 'transcribing', 'transcribed', 'analysing']);
  if (error) throw error;
  return count ?? 0;
}

export async function runTrialStep(input: StepInput): Promise<StepOutcome> {
  const clock = input.now ?? Date.now;
  const deadline = clock() + STEP_BUDGET_MS;
  const { key } = await loadTrialKey(input.db, input.accountId);
  if (!key) return { did: 'stopped', reason: 'no_key' };
  const { data, error } = await input.db.rpc('call_trial_claim', {
    p_account: input.accountId,
  });
  if (error) throw error;
  const claim = (data as Claim[] | null)?.[0];
  if (!claim)
    return { did: 'nothing', left: await left(input.db, input.accountId) };
  const step: Step = { ...input, key, claim, deadline, clock };
  return claim.stage === 'speech' ? writeDown(step) : analyse(step);
}
