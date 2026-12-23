import { describe, expect, it } from 'vitest';

import {
  GROUP_PACE,
  groupPaceOf,
  SLOW_GROUP_PACE,
  slowestPace,
} from './pacing';

describe('groupPaceOf', () => {
  const linked = new Date('2026-12-22T12:18:00.000Z');
  const HOUR = 3_600_000;
  const after = (ms: number) =>
    groupPaceOf(linked, new Date(linked.getTime() + ms));

  it('rests for a day after the phone was linked', () => {
    const rest = { restsUntil: new Date('2026-12-23T12:18:00.000Z') };
    expect(after(0)).toEqual(rest);
    expect(after(24 * HOUR - 1)).toEqual(rest);
  });

  it('then makes one group an hour and five a day for a week', () => {
    expect(SLOW_GROUP_PACE).toEqual({
      minGapMs: HOUR,
      perHour: 1,
      perDay: 5,
      apartMs: HOUR / 2,
    });
    expect(after(24 * HOUR)).toBe(SLOW_GROUP_PACE);
    expect(after(8 * 24 * HOUR - 1)).toBe(SLOW_GROUP_PACE);
  });

  it('then keeps the normal pace, as does a number linked at an unknown time', () => {
    expect(after(8 * 24 * HOUR)).toBe(GROUP_PACE);
    expect(groupPaceOf(null, linked)).toBe(GROUP_PACE);
  });
});

describe('slowestPace', () => {
  it('is what all of them keep', () => {
    expect(slowestPace([GROUP_PACE, SLOW_GROUP_PACE, GROUP_PACE])).toEqual(
      SLOW_GROUP_PACE
    );
    expect(slowestPace([GROUP_PACE, GROUP_PACE])).toEqual(GROUP_PACE);
    // Each limit on its own.
    expect(
      slowestPace([
        { minGapMs: 1, perHour: 9, perDay: 2, apartMs: 1_200_000 },
        { minGapMs: 900_000, perHour: 3, perDay: 9, apartMs: 1 },
      ])
    ).toEqual({
      minGapMs: 900_000,
      perHour: 3,
      perDay: 2,
      apartMs: 1_200_000,
    });
  });
});
