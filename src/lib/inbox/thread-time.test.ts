import { describe, expect, it } from 'vitest';

import { threadTime } from './thread-time';

describe('threadTime', () => {
  it('is 24-hour, two digits each, with no AM/PM', () => {
    const afternoon = new Date(2026, 11, 7, 13, 20, 5);
    const morning = new Date(2026, 11, 7, 1, 5, 0);
    expect(threadTime(afternoon)).toBe('13:20');
    expect(threadTime(morning)).toBe('01:05');
    expect(threadTime(afternoon.toISOString())).toBe('13:20');
  });
});
