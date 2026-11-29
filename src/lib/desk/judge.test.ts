import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  JUDGE_MODES,
  JUDGE_QUESTION_ID,
  parseJudgeSettings,
  thresholdValue,
} from './judge';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/350_desk_judgments.sql'),
  'utf8'
);

describe('the Jev settings mirror 350', () => {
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
