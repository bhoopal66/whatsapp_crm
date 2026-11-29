import { describe, expect, it } from 'vitest';

import { stripAge } from './strip';

describe('stripAge', () => {
  it('is null when nothing waits or the age is unusable', () => {
    expect(stripAge(null)).toBeNull();
    expect(stripAge(undefined)).toBeNull();
    expect(stripAge(Number.NaN)).toBeNull();
    expect(stripAge(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('says now under a minute, and never goes negative', () => {
    expect(stripAge(0)).toEqual({ unit: 'now', n: 0 });
    expect(stripAge(59.9)).toEqual({ unit: 'now', n: 0 });
    expect(stripAge(-30)).toEqual({ unit: 'now', n: 0 });
  });

  it('counts whole minutes, hours and days', () => {
    expect(stripAge(60)).toEqual({ unit: 'min', n: 1 });
    expect(stripAge(38 * 60 + 20)).toEqual({ unit: 'min', n: 38 });
    expect(stripAge(59 * 60 + 59)).toEqual({ unit: 'min', n: 59 });
    expect(stripAge(3600)).toEqual({ unit: 'hour', n: 1 });
    expect(stripAge(47 * 3600 + 3599)).toEqual({ unit: 'hour', n: 47 });
    expect(stripAge(48 * 3600)).toEqual({ unit: 'day', n: 2 });
    expect(stripAge(9 * 86400 + 5)).toEqual({ unit: 'day', n: 9 });
  });
});
