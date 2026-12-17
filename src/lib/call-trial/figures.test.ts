// The trial's figures: prices, totals, estimates and how they are written.
import { describe, expect, it } from 'vitest';

import {
  aedText,
  countText,
  languageName,
  minutesText,
  scoreText,
  usdText,
} from './format';
import { analysisCostUsd, estimateCost, speechCostUsd } from './prices';
import {
  byPerson,
  failuresOf,
  languagesHeard,
  measuredAnalysis,
  monthlyProjection,
  pickable,
  putRow,
  suggestedPeople,
  trialTotals,
  verdictCounts,
  worthRetrying,
} from './report';
import type { TrialPerson, TrialRow } from './types';

const row = (over: Partial<TrialRow> = {}): TrialRow => ({
  callId: 'c1',
  userId: 'u1',
  status: 'done',
  error: null,
  startedAt: '2026-12-10T08:00:00Z',
  direction: 'outbound',
  talkSeconds: 60,
  customer: null,
  audioSeconds: 60,
  speechMs: 4000,
  speechUsd: 0.0015,
  language: 'en',
  speakers: 2,
  words: 100,
  analysisMs: 6000,
  analysisUsd: 0.0005,
  score: 7,
  verdict: null,
  wordsErased: false,
  ...over,
});
const person = (over: Partial<TrialPerson> = {}): TrialPerson => ({
  id: 'u1',
  name: 'Amal',
  calls: 10,
  seconds: 600,
  left: false,
  ...over,
});

describe('prices', () => {
  it('bills the speech model by the minute and the chat model by the token', () => {
    expect(speechCostUsd(120)).toBe(0.003);
    expect(speechCostUsd(null)).toBe(0);
    expect(speechCostUsd(-5)).toBe(0);
    expect(analysisCostUsd(2000, 800)).toBe(0.00156);
    expect(analysisCostUsd(1_000_000, 1_000_000)).toBe(1.5);
  });

  it('estimates from a guess first, then from what was measured', () => {
    const guess = estimateCost(20, 1800);
    expect(guess.speechUsd).toBe(0.045);
    // 20 × 900 + 30 × 400 tokens in, 20 × 700 out.
    expect(guess.analysisUsd).toBe(0.0258);
    expect(guess.totalUsd).toBeCloseTo(0.0708, 6);
    expect(
      estimateCost(20, 1800, { calls: 4, analysisUsd: 0.004 }).analysisUsd
    ).toBe(0.02);
    expect(
      estimateCost(20, 1800, { calls: 0, analysisUsd: 0 }).analysisUsd
    ).toBe(guess.analysisUsd);
    expect(estimateCost(0, 0)).toEqual({
      speechUsd: 0,
      analysisUsd: 0,
      totalUsd: 0,
    });
  });
});

describe('trialTotals', () => {
  it('adds up the cost of every call sent, also the failed ones', () => {
    const t = trialTotals([
      row(),
      row({ callId: 'c2', analysisUsd: 0.0015, score: null }),
      row({ callId: 'c3', status: 'failed', analysisUsd: 0, score: null }),
      row({
        callId: 'c4',
        status: 'queued',
        audioSeconds: null,
        speechMs: null,
        speechUsd: 0,
        analysisMs: null,
        analysisUsd: 0,
        score: null,
      }),
    ]);
    expect(t).toMatchObject({
      calls: 4,
      done: 2,
      failed: 1,
      open: 1,
      queued: 1,
      sent: 3,
      audioMinutes: 3,
      secondsPerCall: 10,
      score: 7,
    });
    expect(t.totalUsd).toBeCloseTo(0.0065, 9);
    expect(t.usdPerCall).toBeCloseTo(0.00325, 9);
    expect(t.usdPerMinute).toBeCloseTo(0.0065 / 3, 9);
  });

  it('leaves calls still in work out of the averages, not out of the bill', () => {
    const t = trialTotals([
      row(),
      // Written down, waiting for its analysis.
      row({
        callId: 'c2',
        status: 'transcribed',
        audioSeconds: 600,
        speechUsd: 0.015,
        analysisUsd: 0,
        score: null,
      }),
    ]);
    const one = trialTotals([row()]);
    expect(t).toMatchObject({ done: 1, open: 1, queued: 0, sent: 2 });
    expect(t.totalUsd).toBeCloseTo(one.totalUsd + 0.015, 9);
    expect(t.usdPerCall).toBeCloseTo(one.totalUsd, 9);
    expect(t.usdPerMinute).toBeCloseTo(one.usdPerMinute!, 9);
  });

  it('counts a failed call that was never answered as not sent', () => {
    const t = trialTotals([
      row({
        status: 'failed',
        audioSeconds: null,
        speechUsd: 0,
        analysisUsd: 0,
      }),
    ]);
    expect(t).toMatchObject({ failed: 1, sent: 0, usdPerCall: null });
  });

  it('has no averages before the first result', () => {
    expect(trialTotals([])).toMatchObject({
      calls: 0,
      totalUsd: 0,
      usdPerCall: null,
      usdPerMinute: null,
      secondsPerCall: null,
      score: null,
    });
  });
});

describe('the report', () => {
  it('compares the people by name', () => {
    const got = byPerson(
      [
        row({ userId: 'u2', score: 5 }),
        row({ callId: 'c2' }),
        row({ callId: 'c3', score: 8 }),
      ],
      [person(), person({ id: 'u2', name: 'Zoya' })]
    );
    expect(got.map((p) => [p.name, p.calls, p.score])).toEqual([
      ['Amal', 2, 7.5],
      ['Zoya', 1, 5],
    ]);
  });

  it('counts the languages of the calls written down', () => {
    expect(
      languagesHeard([
        row({ language: 'hi' }),
        row({ language: 'en' }),
        row({ language: 'en' }),
        row({ language: null }),
        row({ language: null, audioSeconds: null }),
      ])
    ).toEqual([
      { code: 'en', calls: 2 },
      { code: 'hi', calls: 1 },
      { code: null, calls: 1 },
    ]);
  });

  it('counts the verdicts', () => {
    expect(
      verdictCounts([row({ verdict: 'good' }), row({ verdict: 'poor' }), row()])
    ).toEqual({ good: 1, partly: 0, poor: 1, judged: 2 });
  });

  it('names why calls failed and whether another try can help', () => {
    const failures = failuresOf([
      row({ status: 'failed', error: 'no_speech' }),
      row({ status: 'failed', error: 'timeout' }),
      row({ status: 'failed', error: 'timeout' }),
      // Waits for its next try: not given up.
      row({ status: 'queued', error: 'rate_limited' }),
      row(),
    ]);
    expect(failures).toEqual([
      { error: 'timeout', calls: 2 },
      { error: 'no_speech', calls: 1 },
    ]);
    expect(worthRetrying(failures)).toBe(true);
    expect(
      worthRetrying([
        { error: 'no_speech', calls: 1 },
        { error: 'erased', calls: 1 },
      ])
    ).toBe(false);
    expect(worthRetrying([])).toBe(false);
  });

  it('projects a month from the measured analysis', () => {
    const volume = { calls: 100, seconds: 60_000 };
    expect(measuredAnalysis([])).toBeNull();
    expect(monthlyProjection(volume, [])).toMatchObject({
      calls: 100,
      minutes: 1000,
      speechUsd: 1.5,
      measured: false,
    });
    expect(
      monthlyProjection(volume, [
        row({ analysisUsd: 0.001 }),
        row({ analysisUsd: 0.003 }),
        row({ status: 'failed', analysisUsd: 9 }),
      ])
    ).toMatchObject({ analysisUsd: 0.2, totalUsd: 1.7, measured: true });
  });

  it('suggests the people in the trial, then those with most calls', () => {
    const people = [
      person({ id: 'a', calls: 50 }),
      person({ id: 'b', calls: 90 }),
      person({ id: 'c', calls: 5 }),
      person({ id: 'gone', calls: 500, left: true }),
      person({ id: 'nameless', calls: 400, name: '' }),
      person({ id: 'silent', calls: 0 }),
    ];
    expect(suggestedPeople(people, [])).toEqual(['b', 'a']);
    expect(suggestedPeople(people, [row({ userId: 'c' })])).toEqual(['c', 'b']);
    expect(suggestedPeople([], [])).toEqual([]);
    expect(pickable(people).map((p) => p.id)).toEqual(['a', 'b', 'c']);
  });

  it('puts a changed row in its place', () => {
    const rows = [row(), row({ callId: 'c2' })];
    const next = putRow(rows, row({ callId: 'c2', score: 9 }));
    expect(next.map((r) => r.score)).toEqual([7, 9]);
    expect(putRow(rows, row({ callId: 'unknown' }))).toEqual(rows);
  });
});

describe('figures as text', () => {
  it('shows the fractions of a cent one call costs', () => {
    expect(usdText(0.00235)).toBe('$0.0024');
    expect(usdText(0)).toBe('$0.00');
    expect(usdText(0.1)).toBe('$0.10');
    expect(usdText(1234.5)).toBe('$1,234.50');
    expect(aedText(10)).toBe('AED 36.73');
    expect(aedText(0.01)).toBe('AED 0.0367');
  });

  it('writes counts, minutes and scores', () => {
    expect(countText(12339)).toBe('12,339');
    expect(minutesText(29.14)).toBe('29.1');
    expect(minutesText(25452.3)).toBe('25,452');
    expect(scoreText(7)).toBe('7.0');
  });

  it("names a language in the reader's own", () => {
    expect(languageName('hi', 'en')).toBe('Hindi');
    expect(languageName('en', 'ar')).toBe('الإنجليزية');
    expect(languageName('!', 'en')).toBe('!');
  });
});
