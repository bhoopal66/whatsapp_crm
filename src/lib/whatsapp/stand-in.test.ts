import { describe, expect, it } from 'vitest';

import {
  inStandInOrder,
  isNumberDown,
  phoneToStartFrom,
  standInFor,
} from './stand-in';

const n = (
  id: string,
  provider: string,
  extra: Partial<{
    status: string | null;
    isPrimary: boolean;
    isPersonal: boolean;
  }> = {}
) => ({ id, provider, status: 'connected', ...extra });

describe('isNumberDown', () => {
  it("only the health check's definite word counts", () => {
    expect(isNumberDown({ status: 'disconnected' })).toBe(true);
    for (const status of ['connected', '', null, undefined, 'syncing'])
      expect(isNumberDown({ status })).toBe(false);
  });
});

describe('standInFor', () => {
  const down = n('w1', 'whapi', { status: 'disconnected', isPrimary: true });

  it('prefers the same gateway, then the default, then the oldest', () => {
    const o1 = n('o1', 'openwa');
    const w2 = n('w2', 'whapi');
    const w3 = n('w3', 'whapi', { isPrimary: true });
    expect(standInFor(down, [down, o1, w2])?.id).toBe('w2');
    expect(standInFor(down, [down, o1, w2, w3])?.id).toBe('w3');
    expect(standInFor(down, [down, o1])?.id).toBe('o1');
  });

  it('never the number itself, a down one, a personal one or the Cloud API', () => {
    expect(
      standInFor(down, [
        down,
        n('w2', 'whapi', { status: 'disconnected' }),
        n('o1', 'openwa', { isPersonal: true }),
        n('m1', 'meta'),
      ])
    ).toBeNull();
  });

  it('nothing stands in for the Cloud API', () => {
    const meta = n('m1', 'meta', { status: 'disconnected' });
    expect(standInFor(meta, [meta, n('m2', 'meta'), n('w2', 'whapi')])).toBe(
      null
    );
  });

  it('only a number the person may use, their own before a shared one', () => {
    const w2 = n('w2', 'whapi');
    const o1 = n('o1', 'openwa');
    const all = [down, o1, w2];
    expect(standInFor(down, all, { allowedIds: new Set(['o1']) })?.id).toBe(
      'o1'
    );
    expect(standInFor(down, all, { allowedIds: new Set() })).toBeNull();
    expect(standInFor(down, all, { preferIds: ['o1'] })?.id).toBe('o1');
  });
});

describe('phoneToStartFrom', () => {
  const down = n('w1', 'whapi', { status: 'disconnected', isPrimary: true });
  const all = [down, n('w2', 'whapi'), n('m1', 'meta')];
  const from = (usable: string[] | null) =>
    phoneToStartFrom(all, 'whapi', [], usable && new Set(usable))?.id;

  it('is a connected phone the person may use', () => {
    expect(from(null)).toBe('w2');
    expect(from(['w1', 'w2'])).toBe('w2');
    // Theirs, though it is down: what is sent says so.
    expect(from(['w1'])).toBe('w1');
  });

  it("is the default, never a colleague's, for someone who may use none", () => {
    expect(from([])).toBe('w1');
    expect(from(['m1'])).toBe('w1');
  });
});

describe('inStandInOrder', () => {
  it('keeps the given order between equals', () => {
    const list = [n('a', 'openwa'), n('b', 'openwa'), n('c', 'openwa')];
    expect(inStandInOrder(list, 'openwa').map((x) => x.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });
});
