import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LOST_REASONS,
  nextStepOverdue,
  normaliseLoss,
  normaliseNextStep,
} from './next-step';

describe('normaliseNextStep', () => {
  it('trims, and drops the date with a blank step', () => {
    expect(normaliseNextStep('  Call Omar ', '2026-12-31')).toEqual({
      next_step: 'Call Omar',
      next_step_due: '2026-12-31',
    });
    expect(normaliseNextStep('   ', '2026-12-31')).toEqual({
      next_step: null,
      next_step_due: null,
    });
    expect(normaliseNextStep('Call', '')).toEqual({
      next_step: 'Call',
      next_step_due: null,
    });
  });
});

describe('nextStepOverdue', () => {
  afterEach(() => vi.unstubAllEnvs());

  it("goes by the reader's own calendar day, not by UTC", () => {
    // 1 am on 22 December in Dubai, still the 21st in UTC.
    vi.stubEnv('TZ', 'Asia/Dubai');
    const now = new Date('2026-12-21T21:00:00Z');
    expect(now.getHours()).toBe(1);
    expect(nextStepOverdue('2026-12-21', now)).toBe(true);
    expect(nextStepOverdue('2026-12-22', now)).toBe(false);
  });
});

describe('normaliseLoss', () => {
  it('keeps a reason only on a lost deal, as 461 does', () => {
    expect(normaliseLoss('lost', 'price', ' too dear ')).toEqual({
      lost_reason: 'price',
      lost_note: 'too dear',
    });
    expect(normaliseLoss('open', 'price', 'too dear')).toEqual({
      lost_reason: null,
      lost_note: null,
    });
    expect(normaliseLoss('lost', 'weather', '')).toEqual({
      lost_reason: null,
      lost_note: null,
    });
  });
});

it('LOST_REASONS matches 461s CHECK', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(
    'supabase/migrations/461_deal_next_step_loss_reason.sql',
    'utf8'
  );
  const m = /lost_reason IN\s*\(([^)]*)\)/.exec(sql);
  expect(m).not.toBeNull();
  const inSql = [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  expect(inSql).toEqual([...LOST_REASONS]);
});
