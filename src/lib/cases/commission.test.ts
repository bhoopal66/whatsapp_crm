import { describe, expect, it } from 'vitest';

import {
  isMissingTable,
  parseCommissionRate,
  rateFromInput,
  rateText,
} from './commission';

describe('parseCommissionRate', () => {
  it('takes null (clear) and numbers in 0..100 with up to 3 decimals', () => {
    for (const v of [null, 0, 1, 1.5, 2.125, 99.999, 100])
      expect(parseCommissionRate(v)).toEqual({ ok: true, rate: v });
  });

  it('refuses everything else', () => {
    for (const v of [
      undefined,
      -0.001,
      100.001,
      1.2345,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1e-7,
      '1.5',
      '',
      true,
      {},
    ])
      expect(parseCommissionRate(v).ok).toBe(false);
  });
});

describe('rateText', () => {
  it('reads numeric as a number or a string', () => {
    expect(rateText(1.5)).toBe('1.5');
    expect(rateText('2.125')).toBe('2.125');
    expect(rateText(0)).toBe('0');
  });
  it('is null for junk', () => {
    for (const v of [null, undefined, '', 'x', -1, Number.NaN, {}])
      expect(rateText(v)).toBeNull();
  });
});

describe('rateFromInput', () => {
  it('treats empty as no rate and parses a plain decimal', () => {
    expect(rateFromInput('  ')).toBeNull();
    expect(rateFromInput('1.25')).toBe(1.25);
    expect(rateFromInput('100')).toBe(100);
  });
  it('refuses what the API would refuse', () => {
    for (const s of ['1,5', '-1', '101', '1.2345', 'abc', '1e2'])
      expect(rateFromInput(s)).toBeUndefined();
  });
});

describe('isMissingTable', () => {
  it('knows the Postgres and PostgREST codes', () => {
    expect(isMissingTable({ code: '42P01' })).toBe(true);
    expect(isMissingTable({ code: 'PGRST205' })).toBe(true);
    expect(isMissingTable({ code: '42501' })).toBe(false);
    expect(isMissingTable(null)).toBe(false);
  });
});
