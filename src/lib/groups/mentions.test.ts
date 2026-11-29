import { describe, expect, it } from 'vitest';

import { MENTIONS_MAX, normalizeMentions } from './mentions';

describe('normalizeMentions', () => {
  it('keeps a number the text mentions', () => {
    expect(
      normalizeMentions('@971501234567 please check', ['971501234567'])
    ).toEqual(['971501234567']);
  });

  it('strips a leading plus', () => {
    expect(normalizeMentions('hi @971501234567', ['+971501234567'])).toEqual([
      '971501234567',
    ]);
  });

  it('returns [] for junk input', () => {
    for (const raw of [undefined, null, 'x', 5, {}, [1, null, {}], ['abc']]) {
      expect(normalizeMentions('@971501234567', raw)).toEqual([]);
    }
  });

  it('drops numbers of the wrong length', () => {
    expect(
      normalizeMentions('@1234567 @1234567890123456', [
        '1234567',
        '1234567890123456',
      ])
    ).toEqual([]);
  });

  it('drops a number the text does not contain as @digits', () => {
    expect(normalizeMentions('call 971501234567', ['971501234567'])).toEqual(
      []
    );
  });

  it('drops a number that is only the prefix of a longer @number', () => {
    expect(normalizeMentions('@9715012345678', ['971501234567'])).toEqual([]);
  });

  it('dedupes', () => {
    expect(
      normalizeMentions('@971501234567', ['971501234567', '+971501234567'])
    ).toEqual(['971501234567']);
  });

  it('caps the list', () => {
    const nums = Array.from({ length: 60 }, (_, i) => `9715000000${10 + i}`);
    const text = nums.map((n) => `@${n}`).join(' ');
    expect(normalizeMentions(text, nums)).toHaveLength(MENTIONS_MAX);
  });
});
