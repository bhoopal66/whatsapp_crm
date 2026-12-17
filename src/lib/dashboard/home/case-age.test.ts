import { describe, expect, it } from 'vitest';

import type { InboxRow } from '@/lib/cases/ui';

import {
  CASE_AGE_BOUNDS,
  caseAgeBuckets,
  caseAgeHref,
  daysSince,
} from './case-age';

const NOW = new Date('2026-12-16T12:00:00Z');
const ago = (days: number, hours = 0) =>
  new Date(NOW.getTime() - days * 86_400_000 - hours * 3_600_000).toISOString();

const row = (
  lastActivityAt: string | null,
  openedAt: string | null = null
): InboxRow => ({ lastActivityAt, openedAt }) as InboxRow;

describe('daysSince', () => {
  it('counts whole days, never negative, and nothing for a non-date', () => {
    expect(daysSince(ago(0, 23), NOW)).toBe(0);
    expect(daysSince(ago(3, 1), NOW)).toBe(3);
    expect(daysSince(ago(-2), NOW)).toBe(0);
    expect(daysSince(null, NOW)).toBeNull();
    expect(daysSince('not a date', NOW)).toBeNull();
  });
});

describe('caseAgeBuckets', () => {
  it('puts each case in exactly one bucket, edges included', () => {
    const { buckets, counted } = caseAgeBuckets(
      [0, 2, 3, 7, 8, 14, 15, 30, 31, 400].map((d) => row(ago(d))),
      false,
      NOW
    );
    expect(counted).toBe(10);
    expect(buckets.map((b) => b.count.count)).toEqual([2, 2, 2, 2, 2]);
    expect(buckets.map((b) => [b.minDays, b.maxDays])).toEqual(
      CASE_AGE_BOUNDS.map((b) => [...b])
    );
    expect(buckets.every((b) => b.share === 0.2)).toBe(true);
  });

  it('falls back to the opening date, and skips a case with neither', () => {
    const { buckets, counted } = caseAgeBuckets(
      [row(null, ago(20)), row(null, null), row(ago(1), ago(90))],
      false,
      NOW
    );
    expect(counted).toBe(2);
    expect(buckets.map((b) => b.count.count)).toEqual([1, 0, 0, 1, 0]);
  });

  it('marks every count as a floor when the list was cut', () => {
    const { buckets } = caseAgeBuckets([row(ago(1))], true, NOW);
    expect(buckets.every((b) => b.count.atLeast)).toBe(true);
  });

  it('gives empty buckets no width', () => {
    const { buckets, counted } = caseAgeBuckets([], false, NOW);
    expect(counted).toBe(0);
    expect(buckets.every((b) => b.share === 0)).toBe(true);
  });
});

describe('caseAgeHref', () => {
  it('opens the cases quiet for at least the lower bound', () => {
    expect(caseAgeHref({ minDays: 0 })).toBe('/cases');
    expect(caseAgeHref({ minDays: 8 })).toContain('no_activity_days=8');
  });
});
