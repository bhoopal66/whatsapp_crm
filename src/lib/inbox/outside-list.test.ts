import { describe, expect, it } from 'vitest';

import { createOutsideList } from './outside-list';

describe('createOutsideList', () => {
  it('remembers a chat found outside the list', () => {
    const list = createOutsideList();
    expect(list.has('a')).toBe(false);
    list.note('a', false);
    expect(list.has('a')).toBe(true);
    expect(list.has('b')).toBe(false);
  });

  it('forgets a chat an event shows inside the list', () => {
    const list = createOutsideList();
    list.note('a', false);
    list.note('a', true);
    expect(list.has('a')).toBe(false);
  });

  it('noting a chat inside that was never outside changes nothing', () => {
    const list = createOutsideList();
    list.note('a', false);
    list.note('b', true);
    expect(list.has('a')).toBe(true);
    expect(list.has('b')).toBe(false);
  });

  it('starts over at the cap instead of growing without end', () => {
    const list = createOutsideList(2);
    list.note('a', false);
    list.note('b', false);
    // Already remembered: no reset.
    list.note('a', false);
    expect(list.has('a')).toBe(true);
    expect(list.has('b')).toBe(true);
    list.note('c', false);
    expect(list.has('a')).toBe(false);
    expect(list.has('b')).toBe(false);
    expect(list.has('c')).toBe(true);
  });

  it('clear forgets everything', () => {
    const list = createOutsideList();
    list.note('a', false);
    list.clear();
    expect(list.has('a')).toBe(false);
  });
});
