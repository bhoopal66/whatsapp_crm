import { describe, expect, it } from 'vitest';
import { waitingFor } from './number-removal';

describe('waitingFor', () => {
  it('returns the count only for the number it was answered for', () => {
    expect(waitingFor({ id: 'a' }, { id: 'a', count: 3 })).toBe(3);
  });

  it("a late answer for A leaves B's dialog without force", () => {
    expect(waitingFor({ id: 'b' }, { id: 'a', count: 3 })).toBeNull();
  });

  it('no dialog or no answer is null', () => {
    expect(waitingFor(null, { id: 'a', count: 3 })).toBeNull();
    expect(waitingFor({ id: 'a' }, null)).toBeNull();
  });
});
