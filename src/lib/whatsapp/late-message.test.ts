import { expect, it } from 'vitest';

import { isLateMessage, LATE_AFTER_MS } from './late-message';

const now = Date.parse('2026-12-22T12:00:00.000Z');
const ago = (ms: number) => new Date(now - ms).toISOString();

it('is late over an hour after it was written, and not before', () => {
  expect(isLateMessage(ago(LATE_AFTER_MS + 1), now)).toBe(true);
  expect(isLateMessage(ago(LATE_AFTER_MS), now)).toBe(false);
  // A phone's clock may be ahead of ours.
  expect(isLateMessage(ago(-5 * 60_000), now)).toBe(false);
});

it('is not late when nobody can say when it was written', () => {
  for (const at of [null, undefined, '', 'yesterday'])
    expect(isLateMessage(at, now)).toBe(false);
});
