import { describe, expect, it } from 'vitest';

import {
  FORECAST_CATEGORIES,
  isForecastCategory,
  parseWinProbability,
  stageWinShare,
  weightedValue,
} from './forecast';

describe('parseWinProbability', () => {
  it('takes a whole number 0-100, or none', () => {
    expect(parseWinProbability(60)).toBe(60);
    expect(parseWinProbability(' 0 ')).toBe(0);
    expect(parseWinProbability('100')).toBe(100);
    expect(parseWinProbability('')).toBeNull();
    expect(parseWinProbability(null)).toBeNull();
  });
  it('refuses anything else', () => {
    for (const v of [101, -1, 12.5, 'x', '1e2', true, undefined])
      expect(parseWinProbability(v), String(v)).toBeUndefined();
  });
});

it('weightedValue multiplies by the percentage, null when either is missing', () => {
  expect(weightedValue(1000, 60)).toBe(600);
  expect(weightedValue(null, 60)).toBeNull();
  expect(weightedValue(1000, null)).toBeNull();
});

it('isForecastCategory', () => {
  expect(isForecastCategory('commit')).toBe(true);
  expect(isForecastCategory('maybe')).toBe(false);
});

it('FORECAST_CATEGORIES matches 473s CHECK', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync('supabase/migrations/473_deal_forecast.sql', 'utf8');
  const m = /forecast_category IN\s*\(([^)]*)\)/.exec(sql);
  expect(m).not.toBeNull();
  const got = [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  expect(got).toEqual([...FORECAST_CATEGORIES]);
});

describe('stageWinShare', () => {
  const stages = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  it("uses the stage's own probability when set", () => {
    expect(stageWinShare({ id: 'b', win_probability: 35 }, stages)).toBe(0.35);
    expect(stageWinShare({ id: 'b', win_probability: 0 }, stages)).toBe(0);
  });
  it('guesses from the place on the board when none is set', () => {
    expect(
      stageWinShare({ id: 'a', win_probability: null }, stages)
    ).toBeCloseTo(0.1);
    expect(stageWinShare({ id: 'c' }, stages)).toBeCloseTo(0.9);
    expect(stageWinShare({ id: 'd' }, stages)).toBe(1);
  });
});
