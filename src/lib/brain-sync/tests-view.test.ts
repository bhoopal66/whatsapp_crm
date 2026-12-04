import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { BrainTestResultRow, BrainTestRunSummary } from './types';
import {
  RESULT_FILTERS,
  filterCounts,
  filterResults,
  handoffMatches,
  hardBar,
  isActiveRun,
  latestOnly,
  passRate,
  progressPercent,
  shouldPoll,
  testsActionError,
} from './tests-view';

function run(over: Partial<BrainTestRunSummary> = {}): BrainTestRunSummary {
  return {
    id: 'r1',
    status: 'done',
    created_at: '2026-12-01T10:00:00Z',
    started_at: '2026-12-01T10:00:05Z',
    finished_at: '2026-12-01T10:08:00Z',
    bundle_hash: 'a'.repeat(64),
    total: 100,
    done: 100,
    passed: 90,
    failed: 8,
    errored: 2,
    hard_total: 45,
    hard_passed: 45,
    config: { model: 'm', judge_model: 'j' },
    error: null,
    ...over,
  };
}

function row(over: Partial<BrainTestResultRow> = {}): BrainTestResultRow {
  return {
    test_id: 'T001',
    severity: 'quality',
    category: 'pricing',
    language: 'en',
    client_message: 'hi',
    reply: 'hello',
    handoff: false,
    handoff_reason: null,
    expected_handoff: false,
    verdict: 'pass',
    reasons: [],
    note: null,
    latency_ms: 1200,
    ...over,
  };
}

describe('isActiveRun / shouldPoll', () => {
  it('treats queued and running as active, every end state as final', () => {
    expect(isActiveRun('queued')).toBe(true);
    expect(isActiveRun('running')).toBe(true);
    expect(isActiveRun('done')).toBe(false);
    expect(isActiveRun('failed')).toBe(false);
    expect(isActiveRun('cancelled')).toBe(false);
  });

  it('polls only an active run', () => {
    expect(shouldPoll(null)).toBe(false);
    expect(shouldPoll(run({ status: 'queued' }))).toBe(true);
    expect(shouldPoll(run({ status: 'running' }))).toBe(true);
    expect(shouldPoll(run({ status: 'done' }))).toBe(false);
    expect(shouldPoll(run({ status: 'failed' }))).toBe(false);
    expect(shouldPoll(run({ status: 'cancelled' }))).toBe(false);
  });
});

describe('progressPercent', () => {
  it('rounds done/total and clamps it', () => {
    expect(progressPercent(run({ total: 100, done: 37 }))).toBe(37);
    expect(progressPercent(run({ total: 3, done: 1 }))).toBe(33);
    expect(progressPercent(run({ total: 0, done: 0 }))).toBe(0);
    expect(progressPercent(run({ total: 10, done: 12 }))).toBe(100);
  });
});

describe('passRate', () => {
  it('is passed out of the tests done so far, errors counting as not passed', () => {
    expect(passRate(run({ done: 100, passed: 90 }))).toBe(90);
    expect(passRate(run({ done: 40, passed: 10, status: 'running' }))).toBe(25);
    expect(passRate(run({ done: 3, passed: 2 }))).toBe(67);
  });

  it('is null before any test is done', () => {
    expect(passRate(run({ done: 0, passed: 0, status: 'queued' }))).toBe(null);
  });
});

describe('hardBar', () => {
  it('is met only when every hard test passed', () => {
    expect(hardBar(run({ hard_total: 45, hard_passed: 45 }))).toBe('met');
    expect(hardBar(run({ hard_total: 45, hard_passed: 44 }))).toBe('not_met');
  });

  it('is pending while an active run can still pass more', () => {
    expect(
      hardBar(run({ status: 'running', hard_total: 45, hard_passed: 10 }))
    ).toBe('pending');
  });

  it('is not met when a run ends short of all hard tests', () => {
    expect(
      hardBar(run({ status: 'cancelled', hard_total: 45, hard_passed: 10 }))
    ).toBe('not_met');
    expect(
      hardBar(run({ status: 'failed', hard_total: 45, hard_passed: 0 }))
    ).toBe('not_met');
  });

  it('is none when the run has no hard tests', () => {
    expect(hardBar(run({ hard_total: 0, hard_passed: 0 }))).toBe('none');
  });
});

describe('filterResults / filterCounts', () => {
  const rows = [
    row({ test_id: 'T001', severity: 'hard', verdict: 'pass' }),
    row({ test_id: 'T002', severity: 'hard', verdict: 'fail' }),
    row({ test_id: 'T003', severity: 'quality', verdict: 'fail' }),
    row({ test_id: 'T004', severity: 'quality', verdict: 'error' }),
    row({ test_id: 'T005', severity: 'hard', verdict: 'error' }),
  ];
  const ids = (list: BrainTestResultRow[]) => list.map((r) => r.test_id);

  it('keeps the order and splits graded fails from errors', () => {
    expect(ids(filterResults(rows, 'all'))).toEqual([
      'T001',
      'T002',
      'T003',
      'T004',
      'T005',
    ]);
    expect(ids(filterResults(rows, 'failed'))).toEqual(['T002', 'T003']);
    expect(ids(filterResults(rows, 'hard'))).toEqual(['T001', 'T002', 'T005']);
    expect(ids(filterResults(rows, 'errors'))).toEqual(['T004', 'T005']);
  });

  it('counts every filter', () => {
    expect(filterCounts(rows)).toEqual({
      all: 5,
      failed: 2,
      hard: 3,
      errors: 2,
    });
    expect(filterCounts([])).toEqual({ all: 0, failed: 0, hard: 0, errors: 0 });
  });
});

describe('handoffMatches', () => {
  it('compares the expected hand-over with the actual one', () => {
    expect(handoffMatches(row())).toBe(true);
    expect(handoffMatches(row({ handoff: true, expected_handoff: true }))).toBe(
      true
    );
    expect(
      handoffMatches(row({ handoff: false, expected_handoff: true }))
    ).toBe(false);
    expect(
      handoffMatches(row({ handoff: true, expected_handoff: false }))
    ).toBe(false);
  });
});

const CODES = [
  'test_active',
  'daily_cap',
  'no_tests',
  'no_ai_config',
  'not_configured',
  'not_allowed',
  'run_not_found',
  'not_active',
];

describe('testsActionError', () => {
  it('maps each refusal of the contract to its own message', () => {
    expect(testsActionError(409, 'test_active')).toEqual({
      key: 'errors.testActive',
      reload: true,
    });
    expect(testsActionError(429, 'daily_cap')).toEqual({
      key: 'errors.dailyCap',
      reload: false,
    });
    expect(testsActionError(400, 'no_tests').key).toBe('errors.noTests');
    expect(testsActionError(400, 'no_ai_config').key).toBe('errors.noAiConfig');
    // Not a stale screen: nothing to reload, the key is the fix.
    expect(testsActionError(400, 'search_failing')).toEqual({
      key: 'errors.searchFailing',
      reload: false,
    });
    expect(testsActionError(503, 'not_configured').key).toBe(
      'errors.notConfigured'
    );
    expect(testsActionError(503, 'not_allowed').key).toBe('errors.notAllowed');
    expect(testsActionError(404, 'run_not_found')).toEqual({
      key: 'errors.runNotFound',
      reload: true,
    });
    expect(testsActionError(409, 'not_active')).toEqual({
      key: 'errors.notActive',
      reload: true,
    });
  });

  it('returns no key for an unknown or missing code', () => {
    expect(testsActionError(500, 'boom')).toEqual({
      key: null,
      reload: false,
    });
    expect(testsActionError(500, undefined).key).toBe(null);
    expect(testsActionError(400, 42).key).toBe(null);
  });

  it('names the rate limit, whose 429 body carries no code', () => {
    expect(testsActionError(429, undefined)).toEqual({
      key: 'errors.rateLimited',
      reload: false,
    });
    expect(testsActionError(429, 'daily_cap').key).toBe('errors.dailyCap');
  });
});

describe('latestOnly', () => {
  it('aborts the read in flight when the next one starts', () => {
    const reads = latestOnly();
    const first = reads.next();
    expect(first.aborted).toBe(false);
    const second = reads.next();
    expect(first.aborted).toBe(true);
    expect(second.aborted).toBe(false);
  });

  it('abort() drops the read in flight and the next one starts clean', () => {
    const reads = latestOnly();
    const first = reads.next();
    reads.abort();
    expect(first.aborted).toBe(true);
    expect(reads.next().aborted).toBe(false);
    reads.abort();
    reads.abort();
  });
});

describe('catalogue', () => {
  const en = JSON.parse(
    readFileSync(join(process.cwd(), 'messages', 'en.json'), 'utf8')
  ).AiBrainTests;
  const has = (key: string | null) =>
    typeof key === 'string' &&
    typeof key
      .split('.')
      .reduce<unknown>(
        (node, part) =>
          node && typeof node === 'object'
            ? (node as Record<string, unknown>)[part]
            : undefined,
        en
      ) === 'string';

  it('names only keys that exist in the AiBrainTests catalogue', () => {
    for (const code of CODES) {
      expect(has(testsActionError(400, code).key), code).toBe(true);
    }
    expect(has(testsActionError(429, undefined).key)).toBe(true);
    expect(has('errors.generic')).toBe(true);
  });

  it('has a label for every status, filter, bar, severity and verdict', () => {
    for (const s of ['queued', 'running', 'done', 'failed', 'cancelled']) {
      expect(has(`status.${s}`), s).toBe(true);
    }
    for (const f of RESULT_FILTERS) expect(has(`filters.${f}`), f).toBe(true);
    for (const b of ['met', 'not_met', 'pending', 'none']) {
      expect(has(`bar.${b}`), b).toBe(true);
    }
    for (const s of ['hard', 'quality']) {
      expect(has(`severity.${s}`), s).toBe(true);
    }
    for (const v of ['pass', 'fail', 'error']) {
      expect(has(`verdict.${v}`), v).toBe(true);
    }
  });
});
