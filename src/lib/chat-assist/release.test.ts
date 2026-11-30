import { describe, expect, it } from 'vitest';

import { cardsToRelease } from './release';

describe('cardsToRelease', () => {
  const idle = { status: 'pending', pendingId: 'a' };
  const busy = { status: 'pending', pendingId: 'b' };
  const done = { status: 'pending', pendingId: 'c', done: 'confirmed' };
  const unavailable = { status: 'unavailable' };

  it('keeps a card whose confirm is in flight', () => {
    expect(cardsToRelease([busy], 'b')).toEqual([]);
  });

  it('releases an idle undone card', () => {
    expect(cardsToRelease([idle, busy], 'b')).toEqual([idle]);
    expect(cardsToRelease([idle], null)).toEqual([idle]);
  });

  it('keeps done and non-pending cards', () => {
    expect(cardsToRelease([done, unavailable], null)).toEqual([]);
  });
});
