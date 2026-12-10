import { describe, expect, it } from 'vitest';
import { isRtlLocale, mergeMessages } from './merge';

describe('mergeMessages', () => {
  it('keeps every base key the overlay lacks, at any depth', () => {
    const base = { A: { x: 'x', y: { z: 'z' } }, B: { k: 'k' } };
    const merged = mergeMessages(base, { A: { y: { z: 'Z2' } } });
    expect(merged).toEqual({ A: { x: 'x', y: { z: 'Z2' } }, B: { k: 'k' } });
  });
  it('does not change its inputs', () => {
    const base = { A: { x: 'x' } };
    const overlay = { A: { x: 'X' } };
    mergeMessages(base, overlay);
    expect(base).toEqual({ A: { x: 'x' } });
    expect(overlay).toEqual({ A: { x: 'X' } });
  });
  it('lets a string replace a base string and an overlay-only key through', () => {
    expect(mergeMessages({ a: '1' }, { a: '2', b: '3' })).toEqual({
      a: '2',
      b: '3',
    });
  });
});

describe('isRtlLocale', () => {
  it('knows right-to-left locales, with or without a region', () => {
    expect(isRtlLocale('ar')).toBe(true);
    expect(isRtlLocale('ar-AE')).toBe(true);
    for (const l of ['en', 'hi', 'zh', 'ko'])
      expect(isRtlLocale(l)).toBe(false);
  });
});
