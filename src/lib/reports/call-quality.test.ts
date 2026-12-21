import { describe, expect, it } from 'vitest';

import {
  callQualityCsvRows,
  coverage,
  needsCoaching,
  parseCallQualityReport,
  scoreTrend,
  shareOf,
  type CallQualityFigures,
} from './call-quality';

const zero: CallQualityFigures = {
  transcribed: 0,
  analysed: 0,
  scored: 0,
  avgScore: null,
  low: 0,
  mid: 0,
  high: 0,
  positive: 0,
  neutral: 0,
  negative: 0,
  mixed: 0,
  engaged: 0,
  prevScored: 0,
  prevAvgScore: null,
};

describe('parseCallQualityReport', () => {
  it('reads rows and totals in order', () => {
    const r = parseCallQualityReport({
      rows: [
        {
          user_id: 'u1',
          name: 'Amal',
          role: 'agent',
          transcribed: 6,
          analysed: 5,
          scored: 4,
          avg_score: '5.3',
          low: 3,
          mid: 1,
          high: 0,
          positive: 1,
          neutral: 2,
          negative: 1,
          mixed: 1,
          engaged: 2,
          prev_scored: 2,
          prev_avg_score: '7.0',
        },
        { user_id: 'u2', name: 'Badr', role: 'team_leader', avg_score: '10.0' },
      ],
      totals: { analysed: 5, avg_score: '5.3' },
    });
    expect(r.rows[0]).toEqual({
      userId: 'u1',
      name: 'Amal',
      role: 'agent',
      transcribed: 6,
      analysed: 5,
      scored: 4,
      avgScore: 5.3,
      low: 3,
      mid: 1,
      high: 0,
      positive: 1,
      neutral: 2,
      negative: 1,
      mixed: 1,
      engaged: 2,
      prevScored: 2,
      prevAvgScore: 7,
    });
    expect(r.rows[1].avgScore).toBe(10);
    expect(r.totals).toEqual({ ...zero, analysed: 5, avgScore: 5.3 });
  });

  it('skips rows without a user id and reads junk as 0 or null', () => {
    const r = parseCallQualityReport({
      rows: [
        { name: 'no id' },
        { user_id: '' },
        {
          user_id: 'u1',
          analysed: -1,
          scored: 2.5,
          avg_score: 7,
          prev_avg_score: '11.0',
          low: '3',
        },
      ],
    });
    expect(r.rows).toEqual([{ userId: 'u1', name: '', role: '', ...zero }]);
    expect(r.totals).toEqual(zero);
  });

  it('survives a document that is not an object', () => {
    for (const raw of [null, 'x', 3, []]) {
      expect(parseCallQualityReport(raw)).toEqual({ rows: [], totals: zero });
    }
  });
});

describe('scoreTrend', () => {
  it('is null unless both periods have a score', () => {
    expect(scoreTrend({ avgScore: null, prevAvgScore: 6 })).toBeNull();
    expect(scoreTrend({ avgScore: 6, prevAvgScore: null })).toBeNull();
  });

  it('reads half a point or more as a move', () => {
    expect(scoreTrend({ avgScore: 7.2, prevAvgScore: 6.7 })).toEqual({
      delta: 0.5,
      trend: 'up',
    });
    expect(scoreTrend({ avgScore: 5.1, prevAvgScore: 6.3 })).toEqual({
      delta: -1.2,
      trend: 'down',
    });
    expect(scoreTrend({ avgScore: 6.4, prevAvgScore: 6 })).toEqual({
      delta: 0.4,
      trend: 'steady',
    });
  });
});

describe('needsCoaching', () => {
  it('flags an average under 6 over at least 3 scored calls', () => {
    expect(needsCoaching({ avgScore: 5.9, scored: 3 })).toBe(true);
    expect(needsCoaching({ avgScore: 6, scored: 10 })).toBe(false);
    expect(needsCoaching({ avgScore: 2, scored: 2 })).toBe(false);
    expect(needsCoaching({ avgScore: null, scored: 5 })).toBe(false);
  });
});

describe('coverage and shareOf', () => {
  it('is a whole percentage, null without a base, capped at 100', () => {
    expect(coverage({ analysed: 1, transcribed: 3 })).toBe(33);
    expect(coverage({ analysed: 0, transcribed: 0 })).toBeNull();
    expect(coverage({ analysed: 5, transcribed: 2 })).toBe(100);
    expect(shareOf(2, 3)).toBe(67);
    expect(shareOf(1, 0)).toBeNull();
  });
});

describe('callQualityCsvRows', () => {
  it('has one row per person, a totals row and the coaching flag', () => {
    const report = parseCallQualityReport({
      rows: [
        {
          user_id: 'u1',
          name: '=cmd',
          role: 'agent',
          transcribed: 4,
          analysed: 4,
          scored: 4,
          avg_score: '4.5',
          low: 3,
          mid: 1,
          prev_scored: 3,
          prev_avg_score: '5.5',
        },
      ],
      totals: { transcribed: 4, analysed: 4, scored: 4, avg_score: '4.5' },
    });
    const { header, rows } = callQualityCsvRows(report, {
      person: 'Person',
      role: 'Role',
      transcribed: 'Transcribed',
      analysed: 'Analysed',
      scored: 'Scored',
      avgScore: 'Average',
      prevAvgScore: 'Before',
      change: 'Change',
      low: 'Low',
      mid: 'Mid',
      high: 'High',
      positive: 'Positive',
      neutral: 'Neutral',
      negative: 'Negative',
      mixed: 'Mixed',
      engaged: 'Engaged',
      needsCoaching: 'Needs coaching',
      total: 'Total',
      yes: 'Yes',
      roleLabel: (r) => `role:${r}`,
    });
    expect(header).toHaveLength(17);
    expect(rows).toEqual([
      [
        '=cmd',
        'role:agent',
        4,
        4,
        4,
        4.5,
        5.5,
        -1,
        3,
        1,
        0,
        0,
        0,
        0,
        0,
        0,
        'Yes',
      ],
      ['Total', '', 4, 4, 4, 4.5, null, null, 0, 0, 0, 0, 0, 0, 0, 0, ''],
    ]);
  });
});
