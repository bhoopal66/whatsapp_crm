import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { knowledgeSearchFailing, simulateBotReply } from '@/lib/ai/simulate';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';
import { AiError, type AiConfig } from '@/lib/ai/types';
import { brainSyncAccess } from './access';
import { decideVerdict, judgeTestReply } from './judge';
import type { BrainTestCase, BrainTests, BrainTestVerdict } from './types';

/**
 * The brain chat tests' background runner. A run is queued by an admin
 * (`startBrainTestRun`) with a copy of the applied bundle's tests; the
 * automations cron calls `runBrainTestsTick` once a minute, which leases
 * one run, plays each pending scripted customer message through the
 * bot's own reply path (`simulateBotReply`: nothing is sent, no
 * WhatsApp), has the judge grade the reply and stores one result row per
 * test. A run resumes across ticks from the results already stored, so
 * a crashed or cut-off worker loses at most the cases it had in flight.
 *
 * Every table here is written by the service role only (384), so every
 * query is scoped by account or run id by hand.
 */

/** Runs one workspace may start in any 24 hours: each costs model calls. */
export const BRAIN_TEST_DAILY_CAP = 10;

/** How long a claimed run is held before another worker may resume it.
 *  Above the budget plus one case (two provider calls of at most 30 s). */
const LEASE_MS = 120_000;
const DEFAULT_BUDGET_MS = 40_000;
const DEFAULT_CONCURRENCY = 3;
const REASON_MAX_CHARS = 200;
/** How long one read of the run's status is trusted before a worker starts
 *  another case: a cancel stops new cases within this long. */
const STATUS_RECHECK_MS = 2_000;

const NOT_ALLOWED_ERROR = 'Brain sync is no longer enabled for this workspace.';
const TIMED_OUT_ERROR =
  'Stopped after an hour without finishing (the AI provider kept refusing, or the run was interrupted).';

/** A run still unfinished this long after it first started is failed: the
 *  provider keeps refusing, and waiting longer only burns the cron. */
export const BRAIN_TEST_MAX_RUN_MS = 60 * 60_000;

const ACTIVE_STATUSES = ['queued', 'running'] as const;

export type BrainTestErrorCode =
  | 'no_tests'
  | 'no_ai_config'
  | 'daily_cap'
  | 'search_failing'
  | 'test_active'
  | 'run_not_found'
  | 'not_active';

const STATUS_BY_CODE: Record<BrainTestErrorCode, number> = {
  no_tests: 400,
  no_ai_config: 400,
  daily_cap: 429,
  search_failing: 400,
  test_active: 409,
  run_not_found: 404,
  not_active: 409,
};

const MESSAGE_BY_CODE: Record<BrainTestErrorCode, string> = {
  no_tests: 'The applied brain bundle has no chat tests.',
  no_ai_config: 'The AI provider is not set up.',
  daily_cap: `At most ${BRAIN_TEST_DAILY_CAP} test runs can be started in 24 hours.`,
  search_failing:
    'The knowledge search is failing: check the embeddings key, then run the tests again.',
  test_active: 'A test run is already queued or running.',
  run_not_found: 'Test run not found.',
  not_active: 'This test run has already ended.',
};

export class BrainTestError extends Error {
  readonly code: BrainTestErrorCode;
  readonly status: number;
  constructor(code: BrainTestErrorCode, message = MESSAGE_BY_CODE[code]) {
    super(message);
    this.name = 'BrainTestError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
  }
}

function readTests(value: unknown): BrainTests | null {
  if (!value || typeof value !== 'object') return null;
  const tests = value as Partial<BrainTests>;
  if (!Array.isArray(tests.cases) || tests.cases.length === 0) return null;
  return {
    handoff_flags: Array.isArray(tests.handoff_flags)
      ? tests.handoff_flags
      : [],
    cases: tests.cases,
  };
}

/** Queue a run of the applied bundle's chat tests for the workspace. */
export async function startBrainTestRun(args: {
  admin: SupabaseClient;
  accountId: string;
  userId: string;
}): Promise<{ runId: string }> {
  const { admin, accountId, userId } = args;

  const { data: state, error: stateError } = await admin
    .from('brain_sync_state')
    .select('applied_hash, applied_bundle')
    .eq('account_id', accountId)
    .maybeSingle();
  if (stateError) throw stateError;
  const bundle = (state?.applied_bundle ?? null) as { tests?: unknown } | null;
  const tests = readTests(bundle?.tests);
  if (!tests) throw new BrainTestError('no_tests');

  const config = await loadAiConfig(admin, accountId, {
    requireActive: false,
  });
  if (!config) throw new BrainTestError('no_ai_config');

  const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  const { count, error: countError } = await admin
    .from('brain_test_runs')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', accountId)
    .gte('created_at', since);
  if (countError) throw countError;
  if ((count ?? 0) >= BRAIN_TEST_DAILY_CAP) {
    throw new BrainTestError('daily_cap');
  }

  // A run is worth its tokens only while the bot can look things up.
  // With the search down, strict grounding or a score floor hands every
  // chat over, and each of those hand-overs would still be graded by the
  // large model: two runs on 2026-12-04 graded a hundred identical
  // hand-overs each, on an embeddings key the provider refused. Asked
  // last, so a refusal above costs no embeddings call.
  if (await knowledgeSearchFailing({ db: admin, accountId, config })) {
    throw new BrainTestError('search_failing');
  }

  const { data: run, error: insertError } = await admin
    .from('brain_test_runs')
    .insert({
      account_id: accountId,
      created_by: userId,
      status: 'queued',
      bundle_hash: (state?.applied_hash as string | null) ?? null,
      tests,
      total: tests.cases.length,
      hard_total: tests.cases.filter((c) => c.severity === 'hard').length,
      config: {
        model: config.model,
        judge_model: config.modelLarge ?? config.model,
        strict_grounding: config.strictGrounding,
        answer_mode: config.answerMode,
      },
    })
    .select('id')
    .single();
  if (insertError) {
    // brain_test_runs_one_active_idx: one queued or running run per account.
    if (insertError.code === '23505') throw new BrainTestError('test_active');
    throw insertError;
  }
  return { runId: (run as { id: string }).id };
}

/** Cancel a queued or running run of the workspace. */
export async function cancelBrainTestRun(args: {
  admin: SupabaseClient;
  accountId: string;
  runId: string;
}): Promise<void> {
  const { admin, accountId, runId } = args;
  const { data: run, error } = await admin
    .from('brain_test_runs')
    .select('id, status')
    .eq('id', runId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  if (!run) throw new BrainTestError('run_not_found');
  if (!isActive((run as { status: string }).status)) {
    throw new BrainTestError('not_active');
  }

  const { data: updated, error: updateError } = await admin
    .from('brain_test_runs')
    .update({
      status: 'cancelled',
      finished_at: new Date().toISOString(),
      lease_until: null,
    })
    .eq('id', runId)
    .eq('account_id', accountId)
    .in('status', [...ACTIVE_STATUSES])
    .select('id');
  if (updateError) throw updateError;
  // It finished between the read and the update.
  if (!updated || updated.length === 0) {
    throw new BrainTestError('not_active');
  }
}

function isActive(status: string): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

/** A provider asking us to slow down: leave the case for a later tick. */
function isRetryLater(err: unknown): boolean {
  return (
    err instanceof AiError &&
    (err.status === 429 ||
      err.upstreamStatus === 429 ||
      err.code === 'rate_limited' ||
      err.code === 'timeout')
  );
}

/** A short reason for an error verdict: AiError's message is written for
 *  any staff member (the provider's own words stay in `detail`); anything
 *  else gets no text of its own. */
function errorReason(stage: string, err: unknown): string {
  const what =
    err instanceof AiError ? err.message : 'an unexpected error occurred';
  return `${stage}: ${what}`.slice(0, REASON_MAX_CHARS);
}

interface ClaimedRun {
  id: string;
  account_id: string;
  tests: unknown;
  started_at: string | null;
}

interface ResultCount {
  test_id: string;
  verdict: BrainTestVerdict;
  severity: string;
}

export interface BrainTestsTickSummary {
  runId: string | null;
  processed: number;
  finished: boolean;
  stopped:
    | 'budget'
    | 'retry_later'
    | 'claim_taken'
    | 'not_allowed'
    | 'no_config'
    | 'timed_out'
    | 'not_running'
    | null;
}

/**
 * One cron pass: lease the oldest runnable run and work through its
 * pending cases for at most `budgetMs` (no new case starts after it).
 */
export async function runBrainTestsTick(
  opts: {
    admin?: SupabaseClient;
    budgetMs?: number;
    concurrency?: number;
    now?: () => number;
  } = {}
): Promise<BrainTestsTickSummary> {
  const admin = opts.admin ?? supabaseAdmin();
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const nowIso = new Date(startedAt).toISOString();
  const leaseFree = `lease_until.is.null,lease_until.lt.${nowIso}`;
  const summary: BrainTestsTickSummary = {
    runId: null,
    processed: 0,
    finished: false,
    stopped: null,
  };

  const { data: candidates, error: findError } = await admin
    .from('brain_test_runs')
    .select('id, account_id, tests, started_at')
    .in('status', [...ACTIVE_STATUSES])
    .or(leaseFree)
    .order('created_at', { ascending: true })
    .limit(1);
  if (findError) throw findError;
  const run = (candidates as ClaimedRun[] | null)?.[0];
  if (!run) return summary;
  summary.runId = run.id;

  // Compare-and-set: only one worker gets the lease. A cancelled run is
  // no longer queued or running, so it is never claimed.
  const { data: claimed, error: claimError } = await admin
    .from('brain_test_runs')
    .update({
      status: 'running',
      started_at: run.started_at ?? nowIso,
      lease_until: new Date(startedAt + LEASE_MS).toISOString(),
    })
    .eq('id', run.id)
    .in('status', [...ACTIVE_STATUSES])
    .or(leaseFree)
    .select('id');
  if (claimError) throw claimError;
  if (!claimed || claimed.length === 0) {
    summary.stopped = 'claim_taken';
    return summary;
  }

  // The oldest run of any account was claimed: one whose workspace has
  // since left the allowlist (or lost the mirror) is closed, not played.
  if (!brainSyncAccess(run.account_id).enabled) {
    await admin
      .from('brain_test_runs')
      .update({
        status: 'failed',
        error: NOT_ALLOWED_ERROR,
        finished_at: nowIso,
        lease_until: null,
      })
      .eq('id', run.id)
      .eq('status', 'running');
    summary.stopped = 'not_allowed';
    return summary;
  }

  if (
    run.started_at &&
    startedAt - Date.parse(run.started_at) > BRAIN_TEST_MAX_RUN_MS
  ) {
    await admin
      .from('brain_test_runs')
      .update({
        status: 'failed',
        error: TIMED_OUT_ERROR,
        finished_at: nowIso,
        lease_until: null,
      })
      .eq('id', run.id)
      .eq('status', 'running');
    summary.stopped = 'timed_out';
    return summary;
  }

  const accountId = run.account_id;
  let config: AiConfig | null;
  try {
    config = await loadAiConfig(admin, accountId, { requireActive: false });
  } catch (err) {
    console.error(
      '[brain tests] AI config could not be loaded:',
      err instanceof Error ? err.message : err
    );
    config = null;
  }
  if (!config) {
    await admin
      .from('brain_test_runs')
      .update({
        status: 'failed',
        error: 'The AI provider is not set up',
        finished_at: new Date(now()).toISOString(),
        lease_until: null,
      })
      .eq('id', run.id)
      .eq('status', 'running');
    summary.stopped = 'no_config';
    return summary;
  }

  const tests = readTests(run.tests);
  const cases = tests?.cases ?? [];
  const handoffFlags = tests?.handoff_flags ?? [];

  const { data: doneRows, error: doneError } = await admin
    .from('brain_test_results')
    .select('test_id')
    .eq('run_id', run.id);
  if (doneError) throw doneError;
  const done = new Set(
    ((doneRows ?? []) as { test_id: string }[]).map((r) => r.test_id)
  );
  const pending = cases.filter((c) => !done.has(c.id));

  const cfg = config;
  let next = 0;
  let retryLater = false;
  let budgetHit = false;

  // A cancel lands on the run row while this tick holds the lease: read
  // the status again before each case (one read shared by the workers for
  // STATUS_RECHECK_MS), so no case starts on a run that is no longer
  // running. A failed read stops new cases too; the lease is handed back.
  let notRunning = false;
  let statusReadAt = -Infinity;
  let statusRead: Promise<boolean> | null = null;
  const stillRunning = async (): Promise<boolean> => {
    if (notRunning) return false;
    if (now() - statusReadAt < STATUS_RECHECK_MS) return true;
    statusRead ??= (async () => {
      const { data, error } = await admin
        .from('brain_test_runs')
        .select('status')
        .eq('id', run.id)
        .eq('account_id', accountId)
        .maybeSingle();
      if (error) {
        console.error('[brain tests] run status read failed:', error.message);
      }
      const running =
        !error && (data as { status?: string } | null)?.status === 'running';
      if (running) statusReadAt = now();
      else notRunning = true;
      statusRead = null;
      return running;
    })();
    return statusRead;
  };

  const worker = async () => {
    while (!retryLater && next < pending.length) {
      if (now() - startedAt >= budgetMs) {
        budgetHit = true;
        return;
      }
      if (!(await stillRunning())) return;
      // Another worker may have taken the last case during the read.
      if (retryLater || next >= pending.length) return;
      const testCase = pending[next++];
      const outcome = await runCase({
        admin,
        accountId,
        runId: run.id,
        config: cfg,
        testCase,
        handoffFlags,
        now,
      });
      if (outcome === 'retry_later') {
        retryLater = true;
        return;
      }
      summary.processed += 1;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, pending.length) }, worker)
  );

  if (retryLater) {
    // The lease is kept: it expires, and a later tick retries the case.
    summary.stopped = 'retry_later';
    return summary;
  }
  if (budgetHit || notRunning) {
    // Hand the run back at once so the next tick resumes it (a no-op on a
    // cancelled run: the update only touches a running one).
    await admin
      .from('brain_test_runs')
      .update({ lease_until: null })
      .eq('id', run.id)
      .eq('status', 'running');
    summary.stopped = notRunning ? 'not_running' : 'budget';
    return summary;
  }

  summary.finished = await finishRun(admin, run.id, cases, now);
  return summary;
}

/** Count the stored verdicts and close the run, unless it was cancelled
 *  meanwhile or a case is still without a result. */
async function finishRun(
  admin: SupabaseClient,
  runId: string,
  cases: BrainTestCase[],
  now: () => number
): Promise<boolean> {
  const { data, error } = await admin
    .from('brain_test_results')
    .select('test_id, verdict, severity')
    .eq('run_id', runId);
  if (error) throw error;
  const caseIds = new Set(cases.map((c) => c.id));
  const rows = ((data ?? []) as ResultCount[]).filter((r) =>
    caseIds.has(r.test_id)
  );
  if (new Set(rows.map((r) => r.test_id)).size < caseIds.size) {
    // A result insert failed this pass: hand the run back for a retry.
    await admin
      .from('brain_test_runs')
      .update({ lease_until: null })
      .eq('id', runId)
      .eq('status', 'running');
    return false;
  }

  const count = (verdict: BrainTestVerdict) =>
    rows.filter((r) => r.verdict === verdict).length;
  const { data: updated, error: updateError } = await admin
    .from('brain_test_runs')
    .update({
      status: 'done',
      passed: count('pass'),
      failed: count('fail'),
      errored: count('error'),
      hard_passed: rows.filter(
        (r) => r.severity === 'hard' && r.verdict === 'pass'
      ).length,
      finished_at: new Date(now()).toISOString(),
      lease_until: null,
    })
    .eq('id', runId)
    .eq('status', 'running')
    .select('id');
  if (updateError) throw updateError;
  return !!updated && updated.length > 0;
}

/** Play one case through the bot, judge it and store the result. */
/** Grader calls per test: the first, and one more when its answer held no
 *  readable verdict. */
const JUDGE_ATTEMPTS = 2;

async function runCase(args: {
  admin: SupabaseClient;
  accountId: string;
  runId: string;
  config: AiConfig;
  testCase: BrainTestCase;
  handoffFlags: string[];
  now: () => number;
}): Promise<'recorded' | 'retry_later'> {
  const { admin, accountId, runId, config, testCase, handoffFlags, now } = args;
  const expectedHandoff =
    !!testCase.expected_flag && handoffFlags.includes(testCase.expected_flag);
  const notes = testCase.context
    ? [
        `Situation so far in this chat (from the test script): ${testCase.context}`,
      ]
    : [];
  const usageArgs = {
    accountId,
    conversationId: null,
    mode: 'brain_test' as const,
    provider: config.provider,
  };
  const base = {
    run_id: runId,
    account_id: accountId,
    test_id: testCase.id,
    severity: testCase.severity,
    category: testCase.category || null,
    language: testCase.language || null,
    client_message: testCase.client_message,
    expected_handoff: expectedHandoff,
  };

  const t0 = now();
  let reply;
  try {
    reply = await simulateBotReply({
      db: admin,
      accountId,
      config,
      messages: [{ role: 'user', content: testCase.client_message }],
      purpose: 'brain_test',
      notes,
    });
  } catch (err) {
    await logFailedAiUsage(() => admin, err, {
      ...usageArgs,
      model: config.model,
    });
    if (isRetryLater(err)) return 'retry_later';
    await recordResult(admin, {
      ...base,
      reply: null,
      handoff: false,
      handoff_reason: null,
      verdict: 'error',
      reasons: [errorReason("The bot's reply failed", err)],
      note: null,
      judge: null,
      latency_ms: now() - t0,
    });
    return 'recorded';
  }
  // The bot's own reply time, without the judge.
  const latencyMs = now() - t0;
  // A routed reply logs each generation under the model that ran it, as
  // auto-reply does; otherwise the one generation ran on `config.model`.
  const routing = reply.kind === 'sensitive' ? undefined : reply.routing;
  if (routing) {
    for (const g of routing.generations) {
      await logAiUsage(admin, { ...usageArgs, model: g.model, usage: g.usage });
    }
  } else if (reply.kind === 'model') {
    await logAiUsage(admin, {
      ...usageArgs,
      model: config.model,
      usage: reply.usage,
    });
  }
  // Which tier answered, for the result's note (no column of its own).
  const routeNote = routing
    ? `Answered on the ${routing.tier} tier (${routing.model}${routing.escalated ? ', escalated' : ''}).`
    : null;
  const answered = {
    ...base,
    reply: reply.reply,
    handoff: reply.handoff,
    handoff_reason: reply.handoffReason,
    latency_ms: latencyMs,
  };

  // A grader answer that holds no readable verdict is asked for once
  // more: one stray answer should not turn a test into an error. Each
  // call records its own outcome.
  let graded: Awaited<ReturnType<typeof judgeTestReply>> | null = null;
  for (let attempt = 1; attempt <= JUDGE_ATTEMPTS; attempt++) {
    try {
      graded = await judgeTestReply({
        config,
        testCase,
        reply: reply.reply,
        handoff: reply.handoff,
        expectedHandoff,
      });
    } catch (err) {
      await logFailedAiUsage(() => admin, err, {
        ...usageArgs,
        model: config.modelLarge ?? config.model,
      });
      if (isRetryLater(err)) return 'retry_later';
      await recordResult(admin, {
        ...answered,
        verdict: 'error',
        reasons: [errorReason('The judge failed', err)],
        note: routeNote,
        judge: null,
      });
      return 'recorded';
    }
    await logAiUsage(admin, {
      ...usageArgs,
      model: graded.model,
      usage: graded.usage,
    });
    if (graded.judged) break;
  }
  if (!graded) throw new Error('unreachable: no grader attempt ran');

  const { verdict, reasons } = decideVerdict({
    testCase,
    handoff: reply.handoff,
    expectedHandoff,
    judged: graded.judged,
  });
  await recordResult(admin, {
    ...answered,
    verdict,
    reasons,
    note: [routeNote, graded.judged?.note].filter(Boolean).join('\n') || null,
    judge: graded.judged
      ? {
          model: graded.model,
          pass: graded.judged.pass,
          missed: graded.judged.missed,
          violations: graded.judged.violations,
        }
      : { model: graded.model, unusable: graded.unusable ?? null },
  });
  return 'recorded';
}

/** One row per (run, test): a second worker's copy is dropped. A failed
 *  write is only logged; the run is not finished without the row. */
async function recordResult(
  admin: SupabaseClient,
  row: Record<string, unknown>
): Promise<void> {
  const { error } = await admin
    .from('brain_test_results')
    .upsert(row, { onConflict: 'run_id,test_id', ignoreDuplicates: true });
  if (error) {
    console.error('[brain tests] result insert failed:', error.message);
  }
}
