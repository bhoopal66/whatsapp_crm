import { describe, expect, it } from 'vitest';

import { afterFailedSend, isRepeatSend } from './repeat-send';

describe('the voice library double-tap guard', () => {
  const last = { key: 'a', at: 10_000 };
  it.each([
    ['the first send', null, 'a', 10_000, false],
    ['a second tap on the same note', last, 'a', 10_400, true],
    ['the last moment of the guard', last, 'a', 11_499, true],
    ['the same note later', last, 'a', 11_500, false],
    ['another note at once', last, 'b', 10_001, false],
    ['a retry after a failure', afterFailedSend(last, 'a'), 'a', 10_001, false],
    [
      'a tap while another failed',
      afterFailedSend(last, 'b'),
      'a',
      10_001,
      true,
    ],
  ] as const)('%s', (_label, before, key, now, repeat) => {
    expect(isRepeatSend(before, key, now)).toBe(repeat);
  });
});
