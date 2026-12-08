import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  createOutsideList,
  readsUnknownChat,
  readsUnknownUpdate,
} from './outside-list';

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

describe('readsUnknownChat', () => {
  it('reads a chat nothing is known about', () => {
    expect(readsUnknownChat(createOutsideList(), 'a')).toBe(true);
  });

  it('does not read a chat found outside the list', () => {
    const list = createOutsideList();
    list.note('a', false);
    expect(readsUnknownChat(list, 'a')).toBe(false);
    expect(readsUnknownChat(list, 'b')).toBe(true);
  });
});

describe('readsUnknownUpdate', () => {
  it('an update for a chat outside the list is not read, nor is its next message', () => {
    const list = createOutsideList();
    expect(readsUnknownUpdate(list, 'a', false, true)).toBe(false);
    expect(readsUnknownChat(list, 'a')).toBe(false);
  });

  it('an update that brings a chat inside forgets it before the read', () => {
    const list = createOutsideList();
    list.note('a', false);
    expect(readsUnknownUpdate(list, 'a', true, true)).toBe(true);
    // The read that follows is not refused.
    expect(readsUnknownChat(list, 'a')).toBe(true);
  });

  it('a chat inside but not worth reading is not read, and not remembered', () => {
    const list = createOutsideList();
    expect(readsUnknownUpdate(list, 'a', true, false)).toBe(false);
    expect(list.has('a')).toBe(false);
  });

  it('a chat outside is remembered even when the list had no use for it', () => {
    const list = createOutsideList();
    expect(readsUnknownUpdate(list, 'a', false, false)).toBe(false);
    expect(list.has('a')).toBe(true);
  });

  it('a list that is not narrowed reads exactly when it did before', () => {
    // Every chat such a list may show is inside: the answer is
    // `worthReading` alone, and nothing is ever remembered.
    const list = createOutsideList();
    expect(readsUnknownUpdate(list, 'a', true, true)).toBe(true);
    expect(readsUnknownUpdate(list, 'b', true, false)).toBe(false);
    expect(list.has('a')).toBe(false);
    expect(list.has('b')).toBe(false);
  });
});

// The page cannot be mounted here (no DOM): its realtime handlers must at
// least reach the functions above.
describe('inbox/page.tsx', () => {
  const src = readFileSync(
    new URL('../../app/(dashboard)/inbox/page.tsx', import.meta.url),
    'utf8'
  );

  it('asks before it reads a chat it does not hold', () => {
    expect(src).toContain(
      'if (!readsUnknownChat(outsideListOf(outsideListRef), convId)) return;'
    );
  });

  it('judges an update for such a chat from its payload', () => {
    expect(src).toMatch(
      /readsUnknownUpdate\(\s+outsideListOf\(outsideListRef\),\s+conv\.id,\s+inPersonalInbox\(\s+conv,/
    );
  });

  it('remembers a new chat it did not admit, and what a read found', () => {
    expect(src).toContain(
      'outsideListOf(outsideListRef).note(conv.id, false);'
    );
    expect(src).toContain(
      'outsideListOf(outsideListRef).note(fetched.id, admits);'
    );
  });

  it('forgets everything when the rule of the list changes', () => {
    expect(src).toMatch(
      /outsideListRef\.current\?\.clear\(\);\s+\}, \[narrowing, hidePersonalFor, deptView\]\);/
    );
  });
});
