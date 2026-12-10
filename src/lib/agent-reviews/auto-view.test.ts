import { describe, expect, it } from 'vitest';

import type { AutoReviewAgent, AutoReviewOverview } from './auto-types';
import {
  AUTO_RELOAD_MS,
  afterSwitch,
  autoReviewStatus,
  callOutcome,
  dayOfWindow,
  dubaiCallTime,
  dubaiDate,
  laterScore,
  outOfTen,
  queueTotals,
  reloadDue,
  sortAgents,
} from './auto-view';

const NOW = Date.parse('2026-12-10T08:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const on: AutoReviewOverview = {
  enabled: true,
  can_manage: true,
  last_run_at: ago(3),
  paused_reason: null,
  paused_since: null,
  agents: [],
};
const agent = (over: Partial<AutoReviewAgent>): AutoReviewAgent => ({
  user_id: 'u',
  name: 'A',
  joined_at: '2026-12-01T08:00:00Z',
  window_ends_at: '2026-12-31T08:00:00Z',
  reviewed: 0,
  average: null,
  recent_reviewed: 0,
  recent_average: null,
  waiting: 0,
  failed: 0,
  last_call_day: null,
  ...over,
});

describe('autoReviewStatus', () => {
  it('off: what is missing is for someone who can switch it on', () => {
    const off = { ...on, enabled: false };
    expect(autoReviewStatus(off, 'ai_off', NOW)).toEqual({
      kind: 'off',
      canManage: true,
      blocked: 'ai_off',
    });
    expect(
      autoReviewStatus({ ...off, can_manage: false }, 'ai_off', NOW)
    ).toEqual({ kind: 'off', canManage: false, blocked: null });
  });

  it('paused: the stored reason, an unknown one as our own fault', () => {
    const paused = { ...on, paused_reason: 'ai_balance', paused_since: ago(9) };
    expect(autoReviewStatus(paused, null, NOW)).toEqual({
      kind: 'paused',
      reason: 'ai_balance',
      since: ago(9),
    });
    expect(
      autoReviewStatus({ ...paused, paused_reason: 'new_code' }, null, NOW)
    ).toMatchObject({ kind: 'paused', reason: 'internal' });
  });

  it('never ran: starting, or paused without a since when blocked', () => {
    const fresh = { ...on, last_run_at: null };
    expect(autoReviewStatus(fresh, null, NOW)).toEqual({ kind: 'starting' });
    expect(autoReviewStatus(fresh, 'speech_not_set_up', NOW)).toEqual({
      kind: 'paused',
      reason: 'speech_not_set_up',
      since: null,
    });
  });

  it('running up to an hour after the last run, then stalled', () => {
    const at60 = { ...on, last_run_at: ago(60) };
    expect(autoReviewStatus(at60, null, NOW).kind).toBe('running');
    const at61 = { ...on, last_run_at: ago(61) };
    expect(autoReviewStatus(at61, null, NOW)).toEqual({
      kind: 'stalled',
      since: ago(61),
    });
  });

  it('a job that died while paused is stalled: nothing goes on by itself', () => {
    const dead = { ...on, last_run_at: ago(61), paused_reason: 'ai_balance' };
    expect(autoReviewStatus(dead, null, NOW).kind).toBe('stalled');
  });

  it('switched on again after weeks off, it is starting, not stalled', () => {
    const old = { ...on, enabled: false, last_run_at: ago(50_000) };
    expect(autoReviewStatus(afterSwitch(old, true), null, NOW).kind).toBe(
      'starting'
    );
  });
});

it('sorts the lowest average first, ties by name, no score last', () => {
  const list = [
    agent({ name: 'Zed' }),
    agent({ name: 'Cara', average: 7 }),
    agent({ name: 'Ali' }),
    agent({ name: 'Bo', average: 7 }),
    agent({ name: 'Dan', average: 4.5 }),
  ];
  expect(sortAgents(list).map((a) => a.name)).toEqual([
    'Dan',
    'Bo',
    'Cara',
    'Ali',
    'Zed',
  ]);
  expect(list[0].name).toBe('Zed');
});

it('adds up what waits and what failed', () => {
  expect(
    queueTotals([agent({ waiting: 2, failed: 1 }), agent({ waiting: 3 })])
  ).toEqual({ waiting: 5, failed: 1 });
});

describe('dayOfWindow', () => {
  const a = agent({});
  const day = (iso: string) => dayOfWindow(a, Date.parse(iso));
  it('counts Dubai dates, the joining day as day 1', () => {
    expect(day('2026-12-01T09:00:00Z')).toBe(1);
    expect(day('2026-12-01T19:59:00Z')).toBe(1);
    expect(day('2026-12-01T20:00:00Z')).toBe(2);
  });
  it('stays at 30 until the window ends, then is over', () => {
    expect(day('2026-12-31T07:59:00Z')).toBe(30);
    expect(day('2026-12-31T08:00:00Z')).toBeNull();
  });
});

it('says what became of a call; an unknown reason has no words', () => {
  const call = { reason: null, score: null };
  expect(callOutcome({ ...call, state: 'done', score: 7 })).toEqual({
    kind: 'score',
    score: 7,
  });
  expect(callOutcome({ ...call, state: 'queued' })).toEqual({ kind: 'queued' });
  expect(callOutcome({ ...call, state: 'working' })).toEqual({
    kind: 'working',
  });
  expect(
    callOutcome({ ...call, state: 'failed', reason: 'ai_failed' })
  ).toEqual({ kind: 'failed', reason: 'ai_failed' });
  // A skip's code is not a failure's.
  expect(callOutcome({ ...call, state: 'failed', reason: 'expired' })).toEqual({
    kind: 'failed',
    reason: null,
  });
  expect(callOutcome({ ...call, state: 'skipped', reason: 'expired' })).toEqual(
    { kind: 'skipped', reason: 'expired' }
  );
});

it('names the later score only when it differs', () => {
  expect(laterScore({ score: 5 }, 7)).toBe(5);
  expect(laterScore({ score: 7 }, 7)).toBeNull();
  expect(laterScore(null, 7)).toBeNull();
  expect(laterScore({ score: 7 }, null)).toBeNull();
});

it('writes scores out of ten', () => {
  expect(outOfTen(7)).toBe('7 / 10');
  expect(outOfTen(7, 1)).toBe('7.0 / 10');
  expect(outOfTen(6.8, 1)).toBe('6.8 / 10');
});

it('reads again after a minute, only while on and looked at', () => {
  const due = { enabled: true, visible: true, askedAt: 0 };
  expect(reloadDue({ ...due, nowMs: AUTO_RELOAD_MS })).toBe(true);
  expect(reloadDue({ ...due, nowMs: AUTO_RELOAD_MS - 1 })).toBe(false);
  expect(reloadDue({ ...due, visible: false, nowMs: 1e9 })).toBe(false);
  expect(reloadDue({ ...due, enabled: false, nowMs: 1e9 })).toBe(false);
});

it('shows Dubai time wherever the reader is', () => {
  expect(dubaiDate('2026-12-09T21:00:00Z', 'en')).toBe('Dec 10, 2026');
  expect(dubaiCallTime('2026-12-09T21:05:00Z', 'en')).toMatch(
    /^Thu, Dec 10,? .*1:05\sAM$/
  );
});
