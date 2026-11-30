import { describe, expect, it } from 'vitest';

import {
  type QueueKeyPress,
  type QueueKeyTarget,
  queueKeyAction,
  stepFocus,
} from './queue-keys';

const el = (tagName: string, attrs: Record<string, string> = {}) =>
  ({
    tagName,
    isContentEditable: false,
    getAttribute: (n: string) => attrs[n] ?? null,
  }) satisfies QueueKeyTarget;

const press = (
  key: string,
  over: Partial<QueueKeyPress> = {}
): QueueKeyPress => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  target: el('BODY'),
  ...over,
});

describe('queueKeyAction', () => {
  it('maps J, K, Enter, R and N to their actions', () => {
    expect(queueKeyAction(press('j'))).toBe('next');
    expect(queueKeyAction(press('K'))).toBe('prev');
    expect(queueKeyAction(press('Enter'))).toBe('file');
    expect(queueKeyAction(press('r'))).toBe('reject');
    expect(queueKeyAction(press('n'))).toBe('newCase');
    expect(queueKeyAction(press('x'))).toBeNull();
    expect(queueKeyAction(press('Escape'))).toBeNull();
  });

  it('never fires while typing in an input, textarea, select or editable', () => {
    for (const target of [
      el('INPUT'),
      el('TEXTAREA'),
      el('SELECT'),
      { ...el('DIV'), isContentEditable: true },
      el('DIV', { role: 'combobox' }),
    ])
      for (const key of ['j', 'k', 'r', 'n', 'Enter'])
        expect(queueKeyAction(press(key, { target }))).toBeNull();
  });

  it('never fires with Ctrl, Meta or Alt held', () => {
    expect(queueKeyAction(press('r', { ctrlKey: true }))).toBeNull();
    expect(queueKeyAction(press('j', { metaKey: true }))).toBeNull();
    expect(queueKeyAction(press('Enter', { altKey: true }))).toBeNull();
  });

  it('leaves Enter to a focused button or link, and ignores it held down', () => {
    expect(queueKeyAction(press('Enter', { target: el('BUTTON') }))).toBeNull();
    expect(
      queueKeyAction(press('Enter', { target: el('DIV', { role: 'radio' }) }))
    ).toBeNull();
    expect(queueKeyAction(press('Enter', { repeat: true }))).toBeNull();
    expect(queueKeyAction(press('j', { target: el('BUTTON') }))).toBe('next');
  });

  it('reads the physical key on an Arabic or Korean layout', () => {
    expect(queueKeyAction(press('ت', { code: 'KeyJ' }))).toBe('next');
    expect(queueKeyAction(press('ㄱ', { code: 'KeyR' }))).toBe('reject');
  });
});

describe('stepFocus', () => {
  const items = [{ itemId: 'a' }, { itemId: 'b' }, { itemId: 'c' }];

  it('moves one item and stops at the ends', () => {
    expect(stepFocus(items, 'b', 1)).toBe('c');
    expect(stepFocus(items, 'b', -1)).toBe('a');
    expect(stepFocus(items, 'c', 1)).toBe('c');
    expect(stepFocus(items, 'a', -1)).toBe('a');
    expect(stepFocus(items, null, 1)).toBe('a');
    expect(stepFocus([], null, 1)).toBeNull();
  });
});
