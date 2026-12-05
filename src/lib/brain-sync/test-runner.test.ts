import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiError } from '@/lib/ai/types';
import type { BrainTestCase } from './types';

const mocks = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  simulateBotReply: vi.fn(),
  knowledgeSearchFailing: vi.fn(),
  judgeTestReply: vi.fn(),
  logAiUsage: vi.fn(),
  logFailedAiUsage: vi.fn(),
}));

vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => {
    throw new Error('tests pass their own admin client');
  },
}));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: mocks.loadAiConfig }));
vi.mock('@/lib/ai/simulate', () => ({
  simulateBotReply: mocks.simulateBotReply,
  knowledgeSearchFailing: mocks.knowledgeSearchFailing,
}));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: mocks.logAiUsage,
  logFailedAiUsage: mocks.logFailedAiUsage,
}));
vi.mock('./judge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./judge')>()),
  judgeTestReply: mocks.judgeTestReply,
}));

import {
  BRAIN_TEST_DAILY_CAP,
  BRAIN_TEST_MAX_RUN_MS,
  BrainTestError,
  cancelBrainTestRun,
  runBrainTestsTick,
  startBrainTestRun,
} from './test-runner';

// ---------------------------------------------------------------------
// A chainable fake of the admin client: every builder call is recorded,
// and each awaited query answers with the next response queued for its
// table and operation ('select' unless insert/update/upsert was called).

type Call = { method: string; args: unknown[] };
interface Query {
  table: string;
  op: string;
  calls: Call[];
}
type Response = {
  data?: unknown;
  error?: { code?: string; message: string } | null;
  count?: number | null;
};

function fakeAdmin(responses: Record<string, Response[]>) {
  const queries: Query[] = [];
  const from = (table: string) => {
    const query: Query = { table, op: 'select', calls: [] };
    queries.push(query);
    const builder: Record<string, unknown> = {};
    for (const method of [
      'select',
      'insert',
      'update',
      'upsert',
      'eq',
      'in',
      'or',
      'gte',
      'order',
      'limit',
      'single',
      'maybeSingle',
    ]) {
      builder[method] = (...args: unknown[]) => {
        query.calls.push({ method, args });
        if (['insert', 'update', 'upsert'].includes(method)) query.op = method;
        return builder;
      };
    }
    builder.then = (resolve: (r: unknown) => unknown) => {
      const queue = responses[`${table}.${query.op}`] ?? [];
      const next = queue.shift() ?? { data: null, error: null };
      return Promise.resolve({
        data: next.data ?? null,
        error: next.error ?? null,
        count: next.count ?? null,
      }).then(resolve);
    };
    return builder;
  };
  const find = (table: string, op: string) =>
    queries.filter((q) => q.table === table && q.op === op);
  const arg = (q: Query, method: string) =>
    q.calls.find((c) => c.method === method)?.args;
  return { client: { from } as never, queries, find, arg };
}

const CONFIG = {
  provider: 'openai',
  model: 'gpt-small',
  modelLarge: 'gpt-large',
  strictGrounding: true,
  answerMode: 'generate',
};

function testCase(id: string, over: Partial<BrainTestCase> = {}) {
  return {
    id,
    category: 'pricing',
    severity: 'hard',
    language: 'en',
    context: '',
    client_message: `message ${id}`,
    expected: ['be polite'],
    forbidden: ['promise approval'],
    expected_flag: null,
    ...over,
  } satisfies BrainTestCase;
}

/** A workspace on the brain-sync allowlist in the tick tests. */
const ACCOUNT = '0b7c1d8e-4f2a-4c3b-9d1e-2a3b4c5d6e7f';
/** The run-status read a worker makes before starting a case. */
const RUNNING = { data: { status: 'running' } };

const USAGE = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.loadAiConfig.mockResolvedValue(CONFIG);
  mocks.knowledgeSearchFailing.mockResolvedValue(false);
  mocks.simulateBotReply.mockResolvedValue({
    kind: 'model',
    reply: 'Hello',
    handoff: false,
    handoffReason: null,
    usage: USAGE,
    excerpts: 1,
  });
  mocks.judgeTestReply.mockResolvedValue({
    judged: { pass: true, missed: [], violations: [], note: 'fine' },
    usage: USAGE,
    model: 'gpt-large',
  });
});

// ---------------------------------------------------------------------

describe('startBrainTestRun', () => {
  const tests = {
    handoff_flags: ['human'],
    cases: [testCase('T001'), testCase('T002', { severity: 'quality' })],
  };
  const state = {
    data: { applied_hash: 'abc', applied_bundle: { tests } },
  };

  it('queues a run with the tests, counts and config', async () => {
    const db = fakeAdmin({
      'brain_sync_state.select': [state],
      'brain_test_runs.select': [{ count: 3 }],
      'brain_test_runs.insert': [{ data: { id: 'run-1' } }],
    });
    await expect(
      startBrainTestRun({ admin: db.client, accountId: 'a1', userId: 'u1' })
    ).resolves.toEqual({ runId: 'run-1' });
    const [insert] = db.find('brain_test_runs', 'insert');
    expect(db.arg(insert, 'insert')?.[0]).toEqual({
      account_id: 'a1',
      created_by: 'u1',
      status: 'queued',
      bundle_hash: 'abc',
      tests,
      total: 2,
      hard_total: 1,
      config: {
        model: 'gpt-small',
        judge_model: 'gpt-large',
        strict_grounding: true,
        answer_mode: 'generate',
      },
    });
    expect(db.find('brain_sync_state', 'select')[0].calls).toContainEqual({
      method: 'eq',
      args: ['account_id', 'a1'],
    });
  });

  it('refuses a bundle without tests', async () => {
    const db = fakeAdmin({
      'brain_sync_state.select': [
        {
          data: {
            applied_hash: 'abc',
            applied_bundle: { tests: { cases: [] } },
          },
        },
      ],
    });
    await expect(
      startBrainTestRun({ admin: db.client, accountId: 'a1', userId: 'u1' })
    ).rejects.toMatchObject({ code: 'no_tests', status: 400 });
  });

  it('refuses without an AI config', async () => {
    mocks.loadAiConfig.mockResolvedValue(null);
    const db = fakeAdmin({ 'brain_sync_state.select': [state] });
    await expect(
      startBrainTestRun({ admin: db.client, accountId: 'a1', userId: 'u1' })
    ).rejects.toMatchObject({ code: 'no_ai_config', status: 400 });
    expect(mocks.loadAiConfig).toHaveBeenCalledWith(db.client, 'a1', {
      requireActive: false,
    });
  });

  it('refuses past the daily cap', async () => {
    const db = fakeAdmin({
      'brain_sync_state.select': [state],
      'brain_test_runs.select': [{ count: BRAIN_TEST_DAILY_CAP }],
    });
    await expect(
      startBrainTestRun({ admin: db.client, accountId: 'a1', userId: 'u1' })
    ).rejects.toMatchObject({ code: 'daily_cap', status: 429 });
    expect(db.find('brain_test_runs', 'insert')).toHaveLength(0);
    // No embeddings call for a run that is refused anyway.
    expect(mocks.knowledgeSearchFailing).not.toHaveBeenCalled();
  });

  it('refuses while the knowledge search is failing: no run is queued', async () => {
    mocks.knowledgeSearchFailing.mockResolvedValue(true);
    const db = fakeAdmin({
      'brain_sync_state.select': [state],
      'brain_test_runs.select': [{ count: 0 }],
    });
    await expect(
      startBrainTestRun({ admin: db.client, accountId: 'a1', userId: 'u1' })
    ).rejects.toMatchObject({ code: 'search_failing', status: 400 });
    expect(db.find('brain_test_runs', 'insert')).toHaveLength(0);
    expect(mocks.knowledgeSearchFailing).toHaveBeenCalledWith({
      db: db.client,
      accountId: 'a1',
      config: CONFIG,
    });
  });

  it('maps the one-active-run unique index to test_active', async () => {
    const db = fakeAdmin({
      'brain_sync_state.select': [state],
      'brain_test_runs.select': [{ count: 0 }],
      'brain_test_runs.insert': [
        { error: { code: '23505', message: 'duplicate key' } },
      ],
    });
    const err = await startBrainTestRun({
      admin: db.client,
      accountId: 'a1',
      userId: 'u1',
    }).catch((e) => e);
    expect(err).toBeInstanceOf(BrainTestError);
    expect(err).toMatchObject({ code: 'test_active', status: 409 });
  });
});

describe('cancelBrainTestRun', () => {
  it('cancels a running run of the account', async () => {
    const db = fakeAdmin({
      'brain_test_runs.select': [{ data: { id: 'r1', status: 'running' } }],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }],
    });
    await cancelBrainTestRun({
      admin: db.client,
      accountId: 'a1',
      runId: 'r1',
    });
    const [update] = db.find('brain_test_runs', 'update');
    expect(db.arg(update, 'update')?.[0]).toMatchObject({
      status: 'cancelled',
      lease_until: null,
    });
    expect(update.calls).toContainEqual({
      method: 'eq',
      args: ['account_id', 'a1'],
    });
    expect(update.calls).toContainEqual({
      method: 'in',
      args: ['status', ['queued', 'running']],
    });
  });

  it('answers run_not_found for another account or a missing run', async () => {
    const db = fakeAdmin({ 'brain_test_runs.select': [{ data: null }] });
    await expect(
      cancelBrainTestRun({ admin: db.client, accountId: 'a1', runId: 'r1' })
    ).rejects.toMatchObject({ code: 'run_not_found', status: 404 });
  });

  it('answers not_active for a finished run', async () => {
    const db = fakeAdmin({
      'brain_test_runs.select': [{ data: { id: 'r1', status: 'done' } }],
    });
    await expect(
      cancelBrainTestRun({ admin: db.client, accountId: 'a1', runId: 'r1' })
    ).rejects.toMatchObject({ code: 'not_active', status: 409 });
    expect(db.find('brain_test_runs', 'update')).toHaveLength(0);
  });
});

describe('runBrainTestsTick', () => {
  beforeEach(() => {
    vi.stubEnv('BRAIN_ACCOUNT_IDS', ACCOUNT);
    vi.stubEnv('BRAIN_BUNDLE_DIR', '/srv/brain');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const NOW = Date.parse('2026-12-01T10:00:00.000Z');
  const runRow = (cases: BrainTestCase[], flags: string[] = []) => ({
    id: 'r1',
    account_id: ACCOUNT,
    tests: { handoff_flags: flags, cases },
    started_at: null,
  });

  it('claims, processes, records and finishes a run', async () => {
    const cases = [
      testCase('T001'),
      testCase('T002', { severity: 'quality', context: 'Asked about fees' }),
    ];
    mocks.judgeTestReply
      .mockResolvedValueOnce({
        judged: { pass: true, missed: [], violations: [], note: '' },
        usage: USAGE,
        model: 'gpt-large',
      })
      .mockResolvedValueOnce({
        judged: { pass: false, missed: [1], violations: [], note: 'rude' },
        usage: USAGE,
        model: 'gpt-large',
      });
    const db = fakeAdmin({
      'brain_test_runs.select': [{ data: [runRow(cases)] }, RUNNING],
      'brain_test_runs.update': [
        { data: [{ id: 'r1' }] },
        { data: [{ id: 'r1' }] },
      ],
      'brain_test_results.select': [
        { data: [] },
        {
          data: [
            { test_id: 'T001', verdict: 'pass', severity: 'hard' },
            { test_id: 'T002', verdict: 'fail', severity: 'quality' },
          ],
        },
      ],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => NOW,
      concurrency: 1,
    });
    expect(summary).toMatchObject({
      runId: 'r1',
      processed: 2,
      finished: true,
    });

    const [claim, finish] = db.find('brain_test_runs', 'update');
    expect(db.arg(claim, 'update')?.[0]).toEqual({
      status: 'running',
      started_at: '2026-12-01T10:00:00.000Z',
      lease_until: '2026-12-01T10:02:00.000Z',
    });
    expect(claim.calls).toContainEqual({
      method: 'or',
      args: ['lease_until.is.null,lease_until.lt.2026-12-01T10:00:00.000Z'],
    });
    expect(db.arg(finish, 'update')?.[0]).toMatchObject({
      status: 'done',
      passed: 1,
      failed: 1,
      errored: 0,
      hard_passed: 1,
      lease_until: null,
    });
    expect(finish.calls).toContainEqual({
      method: 'eq',
      args: ['status', 'running'],
    });

    const upserts = db.find('brain_test_results', 'upsert');
    expect(upserts).toHaveLength(2);
    expect(db.arg(upserts[1], 'upsert')).toEqual([
      expect.objectContaining({
        run_id: 'r1',
        account_id: ACCOUNT,
        test_id: 'T002',
        verdict: 'fail',
        reasons: ['Missed: be polite'],
        note: 'rude',
        reply: 'Hello',
        latency_ms: 0,
      }),
      { onConflict: 'run_id,test_id', ignoreDuplicates: true },
    ]);

    expect(mocks.simulateBotReply).toHaveBeenNthCalledWith(2, {
      db: db.client,
      accountId: ACCOUNT,
      config: CONFIG,
      messages: [{ role: 'user', content: 'message T002' }],
      purpose: 'brain_test',
      notes: [
        'Situation so far in this chat (from the test script): Asked about fees',
      ],
    });
    expect(mocks.simulateBotReply.mock.calls[0][0].notes).toEqual([]);
    // Bot reply and judge, per case, each logged as brain_test.
    expect(mocks.logAiUsage).toHaveBeenCalledTimes(4);
    for (const [, args] of mocks.logAiUsage.mock.calls) {
      expect(args).toMatchObject({ accountId: ACCOUNT, mode: 'brain_test' });
    }
  });

  it('stops when another worker took the claim', async () => {
    const db = fakeAdmin({
      'brain_test_runs.select': [{ data: [runRow([testCase('T001')])] }],
      'brain_test_runs.update': [{ data: [] }],
    });
    const summary = await runBrainTestsTick({ admin: db.client });
    expect(summary).toMatchObject({ stopped: 'claim_taken', processed: 0 });
    expect(mocks.simulateBotReply).not.toHaveBeenCalled();
    expect(mocks.loadAiConfig).not.toHaveBeenCalled();
  });

  it('skips cases that already have a result', async () => {
    const db = fakeAdmin({
      'brain_test_runs.select': [
        { data: [runRow([testCase('T001'), testCase('T002')])] },
        RUNNING,
      ],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }],
      'brain_test_results.select': [{ data: [{ test_id: 'T001' }] }],
    });
    await runBrainTestsTick({ admin: db.client, now: () => NOW });
    expect(mocks.simulateBotReply).toHaveBeenCalledTimes(1);
    expect(mocks.simulateBotReply.mock.calls[0][0].messages[0].content).toBe(
      'message T002'
    );
  });

  it('starts no new case once the budget is spent, and hands the run back', async () => {
    let clock = NOW;
    mocks.simulateBotReply.mockImplementation(async () => {
      clock += 30_000;
      return {
        kind: 'model',
        reply: 'Hello',
        handoff: false,
        handoffReason: null,
        usage: USAGE,
        excerpts: 1,
      };
    });
    const db = fakeAdmin({
      'brain_test_runs.select': [
        {
          data: [
            runRow([testCase('T001'), testCase('T002'), testCase('T003')]),
          ],
        },
        RUNNING,
        RUNNING,
      ],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }, { data: [] }],
      'brain_test_results.select': [{ data: [] }],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => clock,
      budgetMs: 40_000,
      concurrency: 1,
    });
    expect(summary).toMatchObject({ processed: 2, stopped: 'budget' });
    expect(mocks.simulateBotReply).toHaveBeenCalledTimes(2);
    const updates = db.find('brain_test_runs', 'update');
    expect(db.arg(updates[1], 'update')?.[0]).toEqual({ lease_until: null });
  });

  it('leaves a rate-limited case unrecorded and keeps the lease', async () => {
    mocks.simulateBotReply.mockRejectedValue(
      new AiError('openai rate limit reached', {
        code: 'rate_limited',
        status: 502,
        upstreamStatus: 429,
      })
    );
    const db = fakeAdmin({
      'brain_test_runs.select': [
        { data: [runRow([testCase('T001'), testCase('T002')])] },
        RUNNING,
      ],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }],
      'brain_test_results.select': [{ data: [] }],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => NOW,
      concurrency: 1,
    });
    expect(summary).toMatchObject({ stopped: 'retry_later', processed: 0 });
    expect(mocks.simulateBotReply).toHaveBeenCalledTimes(1);
    expect(db.find('brain_test_results', 'upsert')).toHaveLength(0);
    // Only the claim: no finish, no lease release.
    expect(db.find('brain_test_runs', 'update')).toHaveLength(1);
  });

  it('records another provider error as an error verdict without its body', async () => {
    const err = new AiError('openai API error (500)', {
      code: 'provider_error',
      status: 502,
      detail: 'org-secret quota details',
      usage: USAGE,
    });
    mocks.simulateBotReply.mockRejectedValue(err);
    const db = fakeAdmin({
      'brain_test_runs.select': [
        { data: [runRow([testCase('T001')])] },
        RUNNING,
      ],
      'brain_test_runs.update': [
        { data: [{ id: 'r1' }] },
        { data: [{ id: 'r1' }] },
      ],
      'brain_test_results.select': [
        { data: [] },
        { data: [{ test_id: 'T001', verdict: 'error', severity: 'hard' }] },
      ],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => NOW,
    });
    expect(summary).toMatchObject({ processed: 1, finished: true });
    const [upsert] = db.find('brain_test_results', 'upsert');
    const row = db.arg(upsert, 'upsert')?.[0] as Record<string, unknown>;
    expect(row).toMatchObject({ verdict: 'error', reply: null });
    expect(row.reasons).toEqual([
      "The bot's reply failed: openai API error (500)",
    ]);
    expect(JSON.stringify(row)).not.toContain('org-secret');
    expect(mocks.logFailedAiUsage).toHaveBeenCalledWith(
      expect.any(Function),
      err,
      expect.objectContaining({ mode: 'brain_test', model: 'gpt-small' })
    );
    const updates = db.find('brain_test_runs', 'update');
    expect(db.arg(updates[1], 'update')?.[0]).toMatchObject({
      status: 'done',
      errored: 1,
      passed: 0,
    });
  });

  it('asks the grader once more when its answer holds no verdict', async () => {
    mocks.judgeTestReply
      .mockResolvedValueOnce({
        judged: null,
        usage: USAGE,
        model: 'gpt-large',
        unusable: 'Let me think about this test.',
      })
      .mockResolvedValueOnce({
        judged: { pass: true, missed: [], violations: [], note: 'fine' },
        usage: USAGE,
        model: 'gpt-large',
      });
    const db = fakeAdmin({
      'brain_test_runs.select': [
        { data: [runRow([testCase('T001')])] },
        RUNNING,
      ],
      'brain_test_runs.update': [
        { data: [{ id: 'r1' }] },
        { data: [{ id: 'r1' }] },
      ],
      'brain_test_results.select': [
        { data: [] },
        { data: [{ test_id: 'T001', verdict: 'pass', severity: 'hard' }] },
      ],
    });
    await runBrainTestsTick({ admin: db.client, now: () => NOW });
    expect(mocks.judgeTestReply).toHaveBeenCalledTimes(2);
    const [upsert] = db.find('brain_test_results', 'upsert');
    const row = db.arg(upsert, 'upsert')?.[0] as Record<string, unknown>;
    expect(row).toMatchObject({ verdict: 'pass' });
    // The bot's reply and both grader calls, each with its own outcome.
    expect(mocks.logAiUsage).toHaveBeenCalledTimes(3);
  });

  it('records an error with the start of the answer when both grader answers hold no verdict', async () => {
    mocks.judgeTestReply.mockResolvedValue({
      judged: null,
      usage: USAGE,
      model: 'gpt-large',
      unusable: 'I cannot grade this.',
    });
    const db = fakeAdmin({
      'brain_test_runs.select': [
        { data: [runRow([testCase('T001')])] },
        RUNNING,
      ],
      'brain_test_runs.update': [
        { data: [{ id: 'r1' }] },
        { data: [{ id: 'r1' }] },
      ],
      'brain_test_results.select': [
        { data: [] },
        { data: [{ test_id: 'T001', verdict: 'error', severity: 'hard' }] },
      ],
    });
    await runBrainTestsTick({ admin: db.client, now: () => NOW });
    expect(mocks.judgeTestReply).toHaveBeenCalledTimes(2);
    const [upsert] = db.find('brain_test_results', 'upsert');
    const row = db.arg(upsert, 'upsert')?.[0] as Record<string, unknown>;
    expect(row).toMatchObject({
      verdict: 'error',
      reasons: ['The judge gave no usable answer'],
      judge: { model: 'gpt-large', unusable: 'I cannot grade this.' },
    });
    expect(mocks.logAiUsage).toHaveBeenCalledTimes(3);
  });

  it('logs a routed reply per generation under its model and notes the tier', async () => {
    const routing = {
      tier: 'small',
      model: 'large-m',
      source: 'judged',
      escalated: true,
      generations: [
        { model: 'small-m', usage: USAGE },
        { model: 'large-m', usage: USAGE },
      ],
    };
    mocks.simulateBotReply
      .mockResolvedValueOnce({
        kind: 'model',
        reply: 'Hello',
        handoff: false,
        handoffReason: null,
        usage: USAGE,
        excerpts: 1,
        routing,
      })
      .mockResolvedValueOnce({
        kind: 'gate',
        reply: 'A colleague will reply.',
        handoffReason: 'no_knowledge',
        detail: null,
        routing,
      });
    const db = fakeAdmin({
      'brain_test_runs.select': [
        { data: [runRow([testCase('T001'), testCase('T002')])] },
        RUNNING,
      ],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }],
      'brain_test_results.select': [{ data: [] }, { data: [] }],
    });
    await runBrainTestsTick({
      admin: db.client,
      now: () => NOW,
      concurrency: 1,
    });
    const botModels = mocks.logAiUsage.mock.calls
      .map(([, a]) => a.model)
      .filter((m) => m !== 'gpt-large');
    // Both cases: each generation under the model that ran it, the gate's
    // overruled generations included; never under the account's model.
    expect(botModels).toEqual(['small-m', 'large-m', 'small-m', 'large-m']);
    const notes = db
      .find('brain_test_results', 'upsert')
      .map((q) => (db.arg(q, 'upsert')?.[0] as { note: string | null }).note);
    for (const note of notes) {
      expect(note).toContain(
        'Answered on the small tier (large-m, escalated).'
      );
    }
  });

  it('computes the expected hand-over from handoff_flags', async () => {
    const db = fakeAdmin({
      'brain_test_runs.select': [
        {
          data: [
            runRow(
              [
                testCase('T001', { expected_flag: 'human' }),
                testCase('T002', { expected_flag: 'other' }),
                testCase('T003'),
              ],
              ['human']
            ),
          ],
        },
        RUNNING,
      ],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }],
      'brain_test_results.select': [{ data: [] }, { data: [] }],
    });
    await runBrainTestsTick({ admin: db.client, now: () => NOW });
    const byId = Object.fromEntries(
      mocks.judgeTestReply.mock.calls.map(([a]) => [
        a.testCase.id,
        a.expectedHandoff,
      ])
    );
    expect(byId).toEqual({ T001: true, T002: false, T003: false });
    const rows = db
      .find('brain_test_results', 'upsert')
      .map((q) => db.arg(q, 'upsert')?.[0] as Record<string, unknown>);
    expect(
      Object.fromEntries(rows.map((r) => [r.test_id, r.expected_handoff]))
    ).toEqual({ T001: true, T002: false, T003: false });
    // T001 expected a hand-over the bot did not make: a fail.
    expect(rows.find((r) => r.test_id === 'T001')?.verdict).toBe('fail');
  });

  it('fails the run when the AI config is gone', async () => {
    mocks.loadAiConfig.mockResolvedValue(null);
    const db = fakeAdmin({
      'brain_test_runs.select': [{ data: [runRow([testCase('T001')])] }],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }, { data: null }],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => NOW,
    });
    expect(summary.stopped).toBe('no_config');
    const updates = db.find('brain_test_runs', 'update');
    expect(db.arg(updates[1], 'update')?.[0]).toMatchObject({
      status: 'failed',
      error: 'The AI provider is not set up',
    });
    expect(mocks.simulateBotReply).not.toHaveBeenCalled();
  });

  it('fails a run that has been running for over an hour', async () => {
    const startedAt = new Date(NOW - BRAIN_TEST_MAX_RUN_MS - 1000);
    const db = fakeAdmin({
      'brain_test_runs.select': [
        {
          data: [
            {
              ...runRow([testCase('T001')]),
              started_at: startedAt.toISOString(),
            },
          ],
        },
      ],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }, { data: null }],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => NOW,
    });
    expect(summary.stopped).toBe('timed_out');
    const updates = db.find('brain_test_runs', 'update');
    expect(db.arg(updates[1], 'update')?.[0]).toMatchObject({
      status: 'failed',
      error:
        'Stopped after an hour without finishing (the AI provider kept refusing, or the run was interrupted).',
      finished_at: new Date(NOW).toISOString(),
      lease_until: null,
    });
    expect(updates[1].calls).toContainEqual({
      method: 'eq',
      args: ['status', 'running'],
    });
    expect(mocks.simulateBotReply).not.toHaveBeenCalled();
    expect(db.find('brain_test_results', 'select')).toHaveLength(0);
  });

  it('starts no case once the run was cancelled during the tick', async () => {
    let clock = NOW;
    mocks.simulateBotReply.mockImplementation(async () => {
      clock += 3_000;
      return {
        kind: 'model',
        reply: 'Hello',
        handoff: false,
        handoffReason: null,
        usage: USAGE,
        excerpts: 1,
      };
    });
    const db = fakeAdmin({
      'brain_test_runs.select': [
        {
          data: [
            runRow([testCase('T001'), testCase('T002'), testCase('T003')]),
          ],
        },
        RUNNING,
        { data: { status: 'cancelled' } },
      ],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }, { data: [] }],
      'brain_test_results.select': [{ data: [] }],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => clock,
      concurrency: 1,
    });
    expect(summary).toMatchObject({ processed: 1, stopped: 'not_running' });
    expect(mocks.simulateBotReply).toHaveBeenCalledTimes(1);
    expect(mocks.judgeTestReply).toHaveBeenCalledTimes(1);
    const reads = db.find('brain_test_runs', 'select').slice(1);
    expect(reads).toHaveLength(2);
    expect(reads[0].calls).toContainEqual({ method: 'eq', args: ['id', 'r1'] });
    expect(reads[0].calls).toContainEqual({
      method: 'eq',
      args: ['account_id', ACCOUNT],
    });
    // No finish: only the claim and the guarded hand-back.
    const updates = db.find('brain_test_runs', 'update');
    expect(updates).toHaveLength(2);
    expect(db.arg(updates[1], 'update')?.[0]).toEqual({ lease_until: null });
    expect(updates[1].calls).toContainEqual({
      method: 'eq',
      args: ['status', 'running'],
    });
  });

  it('shares one status read between workers for two seconds', async () => {
    const db = fakeAdmin({
      'brain_test_runs.select': [
        { data: [runRow([testCase('T001'), testCase('T002')])] },
        RUNNING,
      ],
      'brain_test_runs.update': [
        { data: [{ id: 'r1' }] },
        { data: [{ id: 'r1' }] },
      ],
      'brain_test_results.select': [
        { data: [] },
        {
          data: [
            { test_id: 'T001', verdict: 'pass', severity: 'hard' },
            { test_id: 'T002', verdict: 'pass', severity: 'hard' },
          ],
        },
      ],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => NOW,
    });
    expect(summary).toMatchObject({ processed: 2, finished: true });
    expect(db.find('brain_test_runs', 'select')).toHaveLength(2);
  });

  it('fails, without playing a case, a run whose workspace left the allowlist', async () => {
    const db = fakeAdmin({
      'brain_test_runs.select': [
        {
          data: [
            {
              ...runRow([testCase('T001')]),
              account_id: '9f8e7d6c-5b4a-4321-8fed-cba987654321',
            },
          ],
        },
      ],
      'brain_test_runs.update': [{ data: [{ id: 'r1' }] }, { data: null }],
    });
    const summary = await runBrainTestsTick({
      admin: db.client,
      now: () => NOW,
    });
    expect(summary).toMatchObject({ stopped: 'not_allowed', processed: 0 });
    const updates = db.find('brain_test_runs', 'update');
    expect(db.arg(updates[1], 'update')?.[0]).toEqual({
      status: 'failed',
      error: 'Brain sync is no longer enabled for this workspace.',
      finished_at: new Date(NOW).toISOString(),
      lease_until: null,
    });
    expect(updates[1].calls).toContainEqual({
      method: 'eq',
      args: ['status', 'running'],
    });
    expect(mocks.loadAiConfig).not.toHaveBeenCalled();
    expect(mocks.simulateBotReply).not.toHaveBeenCalled();
    expect(db.find('brain_test_results', 'select')).toHaveLength(0);
  });

  it('does nothing when no run is waiting', async () => {
    const db = fakeAdmin({ 'brain_test_runs.select': [{ data: [] }] });
    const summary = await runBrainTestsTick({ admin: db.client });
    expect(summary).toEqual({
      runId: null,
      processed: 0,
      finished: false,
      stopped: null,
    });
    expect(db.find('brain_test_runs', 'update')).toHaveLength(0);
  });
});
