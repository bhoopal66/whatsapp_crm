import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SETTINGS,
  parseSettings,
  readChoice,
  readNoul,
  readScore,
  shownBand,
  thresholdsFor,
} from './bands';

const T = thresholdsFor(DEFAULT_SETTINGS, 'j3_doc_type');

describe('bands', () => {
  it('defaults: Strong >= 0.90 with a 0.10 lead, Possible >= 0.60', () => {
    expect(T).toEqual({ strong: 0.9, possible: 0.6, margin: 0.1 });
    expect(readChoice('a', { a: 0.92, b: 0.05 }, [], T).band).toBe('strong');
    expect(readChoice('a', { a: 0.9, b: 0.1 }, [], T).band).toBe('strong');
    expect(readChoice('a', { a: 0.89, b: 0.05 }, [], T).band).toBe('possible');
    expect(readChoice('a', { a: 0.6, b: 0.4 }, [], T).band).toBe('possible');
    expect(readChoice('a', { a: 0.59, b: 0.41 }, [], T).band).toBe('none');
  });

  it('no Strong without the margin over the runner-up', () => {
    const r = readChoice('a', { a: 0.91, b: 0.85 }, [], {
      ...T,
      margin: 0.1,
    });
    expect(r.band).toBe('possible');
    expect(r.runnerUp).toBe(0.85);
  });

  it('a no-match option is never banded', () => {
    expect(readChoice('none', { none: 0.99 }, ['none'], T).band).toBe('none');
  });

  it('nouls band on the side they lean to', () => {
    expect(readNoul(0.97, T)).toEqual({
      answer: 'yes',
      p: 0.97,
      band: 'strong',
    });
    expect(readNoul(0.03, T)).toEqual({
      answer: 'no',
      p: 0.03,
      band: 'strong',
    });
    expect(readNoul(0.3, T).band).toBe('possible');
    expect(readNoul(0.5, T).band).toBe('none');
    expect(readNoul(Number.NaN, T).answer).toBe('no');
  });

  it('scores take the nearest level and band on confidence', () => {
    expect(readScore(2.4, 0.95, 4, T)).toEqual({ level: 2, band: 'strong' });
    expect(readScore(9, 0.7, 4, T)).toEqual({ level: 3, band: 'possible' });
  });

  it('a per-question override wins', () => {
    const s = {
      ...DEFAULT_SETTINGS,
      thresholds: { j4_case: { strong: 0.95, margin: 0.2 } },
    };
    expect(thresholdsFor(s, 'j4_case')).toEqual({
      strong: 0.95,
      possible: 0.6,
      margin: 0.2,
    });
    expect(thresholdsFor(s, 'j1_kind').strong).toBe(0.9);
  });

  it('a demoted Strong shows as Possible, for its version and bank only', () => {
    const s = {
      ...DEFAULT_SETTINGS,
      demoted: [
        {
          questionId: 'j4_case',
          questionVersion: 'qs-desk-judge-v1',
          bankCode: 'RAK',
        },
        {
          questionId: 'j3_doc_type',
          questionVersion: 'qs-desk-judge-v1',
          bankCode: '*',
        },
      ],
    };
    expect(shownBand('strong', s, 'j4_case', 'qs-desk-judge-v1', 'RAK')).toBe(
      'possible'
    );
    expect(shownBand('strong', s, 'j4_case', 'qs-desk-judge-v1', 'ENBD')).toBe(
      'strong'
    );
    expect(
      shownBand('strong', s, 'j3_doc_type', 'qs-desk-judge-v1', null)
    ).toBe('possible');
    // a new question version restarts the evaluation: no demotion carries over
    expect(shownBand('strong', s, 'j4_case', 'qs-desk-judge-v2', 'RAK')).toBe(
      'strong'
    );
    expect(shownBand('possible', s, 'j4_case', 'qs-desk-judge-v1', 'RAK')).toBe(
      'possible'
    );
  });

  it('reads 247 settings: off and shadow by default', () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    const s = parseSettings({
      enabled: true,
      mode: 'live',
      strong_min: '0.950',
      possible_min: 0.7,
      margin_min: 0.15,
      target_precision: 0.99,
      thresholds: { j1_kind: { strong: 0.97, junk: 'x' } },
      updated_at: '2026-11-29T10:00:00Z',
      demoted: [
        {
          question_id: 'j1_kind',
          question_version: 'qs-desk-judge-v1',
          bank_code: '*',
        },
      ],
    });
    expect(s.enabled).toBe(true);
    expect(s.strongMin).toBe(0.95);
    expect(s.thresholds).toEqual({ j1_kind: { strong: 0.97 } });
    expect(s.demoted).toHaveLength(1);
  });
});
