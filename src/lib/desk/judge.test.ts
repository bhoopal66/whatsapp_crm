import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  JUDGE_MODES,
  JUDGE_QUESTION_ID,
  bandBadge,
  judgeQuestionKey,
  judgmentWording,
  jevBankModes,
  jevMayShow,
  parseJudgePrecision,
  parseJudgeSettings,
  parseThresholdInput,
  strongPrecision,
  thresholdPairError,
  thresholdRows,
  thresholdValue,
  visibleJudgments,
  type JudgeSettings,
} from './judge';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/367_desk_judgments.sql'),
  'utf8'
);

describe('the Jev settings mirror 367', () => {
  it('has the modes the CHECK admits', () => {
    expect(SQL).toContain(
      `CHECK (mode IN (${JUDGE_MODES.map((m) => `'${m}'`).join(', ')}))`
    );
  });

  it('has the question id shape the CHECK admits', () => {
    expect(SQL).toContain(`question_id ~ '${JUDGE_QUESTION_ID.source}'`);
  });
});

describe('parseJudgeSettings', () => {
  it('reads the settings', () => {
    expect(
      parseJudgeSettings({
        enabled: true,
        strong_target: '0.980',
        banks: [
          { bank_code: 'RAK', mode: 'shadow' },
          { bank_code: 'ENBD', mode: 'loud' },
        ],
        thresholds: [
          { question_id: 'J1', strong: 0.9, possible: '0.6', demoted_at: null },
        ],
      })
    ).toEqual({
      enabled: true,
      strongTarget: 0.98,
      banks: [
        { bankCode: 'RAK', mode: 'shadow' },
        { bankCode: 'ENBD', mode: 'off' },
      ],
      thresholds: [
        { questionId: 'J1', strong: 0.9, possible: 0.6, demotedAt: null },
      ],
    });
  });

  it('reads anything unreadable as off', () => {
    expect(parseJudgeSettings(null)).toEqual({
      enabled: false,
      strongTarget: 0.98,
      banks: [],
      thresholds: [],
    });
    expect(parseJudgeSettings({ enabled: 'true' }).enabled).toBe(false);
  });

  it('unwraps an answer keyed by the function name', () => {
    expect(
      parseJudgeSettings({ desk_judge_settings_get: { enabled: true } }).enabled
    ).toBe(true);
  });
});

describe('thresholdValue', () => {
  it('takes null or a probability in (0, 1]', () => {
    expect(thresholdValue(null)).toBeNull();
    expect(thresholdValue(0.9)).toBe(0.9);
    expect(thresholdValue(1)).toBe(1);
    for (const bad of [0, -0.1, 1.1, '0.9', Number.NaN, undefined])
      expect(thresholdValue(bad)).toBeUndefined();
  });
});

describe('visibleJudgments (what a sorter is shown, 373)', () => {
  const row = (o: Record<string, unknown> = {}) => ({
    question_id: 'J1',
    answer: 'pending_doc',
    band: 'strong',
    mode: 'on',
    shown: true,
    ...o,
  });

  it('keeps a shown Strong or Possible answer of a bank in mode on', () => {
    expect(
      visibleJudgments([
        row({ question_id: 'J2', answer: 'RAK', band: 'possible' }),
        row(),
      ])
    ).toEqual([
      { questionId: 'J1', answer: 'pending_doc', band: 'strong' },
      { questionId: 'J2', answer: 'RAK', band: 'possible' },
    ]);
  });

  it('shows nothing stored in shadow, not shown, or without a band', () => {
    expect(
      visibleJudgments([
        row({ mode: 'shadow', shown: false }),
        row({ question_id: 'J2', mode: 'shadow' }),
        row({ question_id: 'J3', shown: false }),
        row({ question_id: 'J6', band: 'none' }),
        row({ question_id: 'J7a', shown: 'true' }),
      ])
    ).toEqual([]);
  });

  it('fails closed on anything malformed, one row per question, in order', () => {
    expect(visibleJudgments(null)).toEqual([]);
    expect(visibleJudgments({ question_id: 'J1' })).toEqual([]);
    expect(
      visibleJudgments([
        row({ question_id: 'J10b', answer: 'high' }),
        row({ question_id: 'J7b', answer: 'yes' }),
        row({ question_id: 'J7a', answer: 'free text here' }),
        row({ question_id: 'hello' }),
        row(),
        row({ answer: 'info' }),
      ]).map((j) => `${j.questionId}:${j.answer}`)
    ).toEqual(['J1:pending_doc', 'J7b:yes', 'J10b:high']);
  });
});

describe('bandBadge and judgmentWording', () => {
  it('words a band with a status tone', () => {
    expect(bandBadge('strong')).toEqual({
      labelKey: 'bands.strong',
      className: 'bg-success-soft text-success',
    });
    expect(bandBadge('possible').labelKey).toBe('bands.possible');
  });

  it('words each question, never the raw label for an unknown answer', () => {
    const w = (questionId: string, answer: string) =>
      judgmentWording({ questionId, answer, band: 'strong' });
    expect(w('J1', 'pending_doc')).toEqual({
      question: 'kind',
      kind: 'key',
      key: 'kind_pending_doc',
    });
    expect(w('J1', 'nonsense')).toEqual({
      question: 'kind',
      kind: 'key',
      key: 'unknown',
    });
    expect(w('J2', 'RAK')).toEqual({
      question: 'bank',
      kind: 'bank',
      code: 'RAK',
    });
    expect(w('J2', 'none_stated')).toMatchObject({ key: 'noBank' });
    expect(w('J3', 'moa')).toEqual({
      question: 'doc',
      kind: 'doc',
      key: 'moa',
    });
    expect(w('J3', 'unreadable')).toMatchObject({ key: 'doc_unreadable' });
    expect(w('J7a', 'no')).toEqual({
      question: 'legible',
      kind: 'key',
      key: 'no',
    });
    expect(w('J9b', 'yes')).toMatchObject({ question: 'sameAs', key: 'yes' });
    expect(w('J10b', 'urgent')).toMatchObject({ key: 'urgency_urgent' });
    expect(w('J5', 'yes')).toEqual({
      question: 'other',
      kind: 'key',
      key: 'unknown',
    });
  });
});

describe('threshold inputs (the route and 367 rule)', () => {
  it('reads blank as null and refuses out of (0, 1]', () => {
    expect(parseThresholdInput('  ')).toBeNull();
    expect(parseThresholdInput('0.9')).toBe(0.9);
    expect(parseThresholdInput('1')).toBe(1);
    for (const bad of ['0', '1.01', '-0.2', 'abc'])
      expect(parseThresholdInput(bad)).toBeUndefined();
  });

  it('wants Possible at or below Strong', () => {
    expect(thresholdPairError(0.9, 0.6)).toBeNull();
    expect(thresholdPairError(null, 0.6)).toBeNull();
    expect(thresholdPairError(0.9, 0.9)).toBeNull();
    expect(thresholdPairError(0.6, 0.9)).toBe('order');
    expect(thresholdPairError(undefined, 0.5)).toBe('range');
  });
});

describe('thresholdRows', () => {
  it('lists every question, stored values over the defaults, in order', () => {
    const rows = thresholdRows([
      { questionId: 'J3', strong: 0.95, possible: 0.7, demotedAt: null },
      { questionId: 'J11', strong: 0.9, possible: null, demotedAt: null },
    ]);
    expect(rows.map((r) => r.questionId)).toEqual([
      'J1',
      'J2',
      'J3',
      'J6',
      'J7a',
      'J7b',
      'J9a',
      'J9b',
      'J9c',
      'J10a',
      'J10b',
      'J11',
    ]);
    expect(rows[0]).toEqual({
      questionId: 'J1',
      strong: null,
      possible: null,
      demotedAt: null,
    });
    expect(rows[2]).toMatchObject({ strong: 0.95, possible: 0.7 });
    expect(judgeQuestionKey('J7b')).toBe('complete');
    expect(judgeQuestionKey('J11')).toBe('other');
  });
});

describe('jevMayShow', () => {
  const base: JudgeSettings = {
    enabled: true,
    strongTarget: 0.98,
    banks: [],
    thresholds: [],
  };
  it('asks only while the switch is on and some bank is in mode On', () => {
    expect(
      jevMayShow({ ...base, banks: [{ bankCode: 'ENBD', mode: 'on' }] })
    ).toBe(true);
    expect(
      jevMayShow({ ...base, banks: [{ bankCode: 'ENBD', mode: 'shadow' }] })
    ).toBe(false);
    expect(jevMayShow({ ...base, banks: [] })).toBe(false);
    expect(
      jevMayShow({
        ...base,
        enabled: false,
        banks: [{ bankCode: 'ENBD', mode: 'on' }],
      })
    ).toBe(false);
  });
});

describe('the Overview Jev line', () => {
  const row = (over: object) => ({
    question_id: 'J1',
    bank_code: 'RAK',
    band: 'strong',
    decided: 10,
    correct: 9,
    hit_rate: '0.9000',
    ...over,
  });

  it('parses precision rows and drops malformed ones', () => {
    expect(parseJudgePrecision(null)).toEqual([]);
    expect(parseJudgePrecision({ question_id: 'J1' })).toEqual([]);
    expect(
      parseJudgePrecision([
        row({}),
        row({ bank_code: null, band: 'possible', decided: '4', correct: '2' }),
        row({ band: 'none' }),
        row({ question_id: 7 }),
        row({ decided: -1 }),
        row({ correct: 11 }),
        row({ decided: 'x' }),
        row({ bank_code: 5 }),
        'junk',
      ])
    ).toEqual([
      {
        questionId: 'J1',
        bankCode: 'RAK',
        band: 'strong',
        decided: 10,
        correct: 9,
      },
      {
        questionId: 'J1',
        bankCode: null,
        band: 'possible',
        decided: 4,
        correct: 2,
      },
    ]);
  });

  it('sums Strong only, null when nothing was decided', () => {
    const rows = parseJudgePrecision([
      row({}),
      row({ question_id: 'J2', decided: 60, correct: 60 }),
      row({ band: 'possible', decided: 100, correct: 1 }),
    ]);
    expect(strongPrecision(rows)).toEqual({ decided: 70, correct: 69 });
    expect(
      strongPrecision(rows.filter((r) => r.band === 'possible'))
    ).toBeNull();
    expect(strongPrecision([])).toBeNull();
  });

  it('lists on and shadow banks by name, off banks omitted', () => {
    const s: JudgeSettings = {
      enabled: true,
      strongTarget: 0.98,
      thresholds: [],
      banks: [
        { bankCode: 'ENBD', mode: 'on' },
        { bankCode: 'CBD', mode: 'shadow' },
        { bankCode: 'FAB', mode: 'off' },
        { bankCode: 'RAK', mode: 'on' },
      ],
    };
    const names: Record<string, string> = { RAK: 'RAKBANK' };
    expect(jevBankModes(s, (c) => names[c] ?? c)).toEqual({
      on: ['ENBD', 'RAKBANK'],
      shadow: ['CBD'],
    });
  });
});
