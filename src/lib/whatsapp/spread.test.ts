import { describe, expect, it } from 'vitest';

import {
  accessTo,
  leastBusy,
  newChatNumber,
  newChatPhone,
  parseNumberLoads,
  sharedStart,
} from './spread';

const phone = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  provider: 'openwa',
  status: 'connected',
  ...over,
});

/** The answer of `wa_number_load` for these numbers. */
const answer = (numbers: Record<string, unknown>[], on = true) => ({
  on,
  numbers: numbers.map((n) => ({
    today: 0,
    limit: 50,
    campaign_limit: 25,
    recent: 0,
    last_at: null,
    groups: 0,
    linked_at: null,
    ...n,
  })),
});
const loads = (...numbers: Record<string, unknown>[]) =>
  parseNumberLoads(answer(numbers))!;

describe('parseNumberLoads', () => {
  it('reads what the database counted', () => {
    const parsed = loads({
      id: 'f1',
      today: 12,
      limit: 50,
      campaign_limit: 25,
      recent: 3,
      last_at: '2026-12-22T11:00:00+00:00',
      groups: 2,
      linked_at: '2026-12-22T10:00:00+00:00',
    });
    expect(parsed.get('f1')).toEqual({
      today: 12,
      limit: 50,
      campaignLimit: 25,
      recent: 3,
      lastAt: Date.UTC(2026, 11, 22, 11),
      groups: 2,
      linkedAt: Date.UTC(2026, 11, 22, 10),
    });
  });

  it('a campaign that is held to no limit has none', () => {
    expect(loads({ id: 'f1', campaign_limit: null }).get('f1')).toMatchObject({
      campaignLimit: null,
      lastAt: null,
      linkedAt: null,
    });
  });

  it('is nothing while new work is not shared', () => {
    expect(parseNumberLoads(answer([{ id: 'f1' }], false))).toBeNull();
    expect(parseNumberLoads(null)).toBeNull();
    expect(parseNumberLoads({ on: true })).toBeNull();
  });
});

describe('leastBusy', () => {
  const numbers = [phone('f1'), phone('f2'), phone('f3')];

  it('is the number with the fewest new chats since all are connected', () => {
    // f2 was down all morning: its 1 of today does not make it catch up.
    const l = loads(
      { id: 'f1', today: 30, recent: 2 },
      { id: 'f2', today: 1, recent: 1 },
      { id: 'f3', today: 20, recent: 0 }
    );
    expect(leastBusy(numbers, l)?.id).toBe('f3');
  });

  it('takes turns when they are even: the last start longest ago', () => {
    const l = loads(
      { id: 'f1', recent: 1, last_at: '2026-12-22T11:02:00Z' },
      { id: 'f2', recent: 1, last_at: '2026-12-22T11:00:00Z' },
      { id: 'f3', recent: 1, last_at: '2026-12-22T11:01:00Z' }
    );
    expect(leastBusy(numbers, l)?.id).toBe('f2');
    expect(
      leastBusy(numbers, loads({ id: 'f1' }, { id: 'f2' }, { id: 'f3' }))?.id
    ).toBe('f1');
  });

  it('spreads new chats evenly, one after the other', () => {
    const counts: Record<string, number> = { f1: 0, f2: 0, f3: 0 };
    for (let i = 0; i < 30; i++) {
      const l = loads(
        ...Object.entries(counts).map(([id, recent]) => ({ id, recent }))
      );
      counts[leastBusy(numbers, l)!.id]++;
    }
    expect(counts).toEqual({ f1: 10, f2: 10, f3: 10 });
  });

  it('one with room for today before one at its limit, however few it had lately', () => {
    const l = loads(
      { id: 'f1', today: 10, limit: 10, recent: 0 },
      { id: 'f2', today: 49, recent: 9 }
    );
    expect(leastBusy(numbers, l)?.id).toBe('f2');
  });

  it('names one even when all are at their limit: the send says why', () => {
    const l = loads(
      { id: 'f1', today: 50, recent: 9 },
      { id: 'f2', today: 50, recent: 4 }
    );
    expect(leastBusy(numbers, l)?.id).toBe('f2');
  });

  it('never one that is disconnected, or that takes no part', () => {
    const l = loads({ id: 'f1' }, { id: 'f2', recent: 5 });
    const down = [phone('f1', { status: 'disconnected' }), ...numbers.slice(1)];
    expect(leastBusy(down, l)?.id).toBe('f2');
    expect(
      leastBusy([phone('f1', { status: 'disconnected' }), phone('hr')], l)
    ).toBeNull();
  });
});

describe('sharedStart', () => {
  const [f1, f2, f3] = [phone('f1'), phone('f2'), phone('f3')];
  const l = loads(
    { id: 'f1', recent: 3 },
    { id: 'f2', recent: 1 },
    { id: 'f3', recent: 2 }
  );

  it('gives the default number’s work to the one whose turn it is', () => {
    expect(sharedStart(f1, [f1, f2, f3], l)).toBe(f2);
    // Of those this person may use.
    expect(sharedStart(f1, [f1, f3], l)).toBe(f3);
  });

  it('leaves the official number and an HR line their own work', () => {
    const meta = phone('meta', { provider: 'meta' });
    expect(sharedStart(meta, [meta, f1, f2], l)).toBe(meta);
    const hr = phone('hr');
    expect(sharedStart(hr, [hr, f1, f2], l)).toBe(hr);
  });

  it('is the default number itself while nothing is shared, or none is left', () => {
    expect(sharedStart(f1, [f1, f2], null)).toBe(f1);
    const down = phone('f1', { status: 'disconnected' });
    expect(sharedStart(down, [down], l)).toBe(down);
  });

  it('keeps to the number the screen named, while that one still can', () => {
    expect(sharedStart(f1, [f1, f2, f3], l, 'f3')).toBe(f3);
    // Not theirs to use, disconnected, full, or not one that shares.
    expect(sharedStart(f1, [f1, f2], l, 'f3')).toBe(f2);
    const down = phone('f3', { status: 'disconnected' });
    expect(sharedStart(f1, [f1, f2, down], l, 'f3')).toBe(f2);
    const full = loads(
      { id: 'f1', recent: 3 },
      { id: 'f2' },
      { id: 'f3', today: 50 }
    );
    expect(sharedStart(f1, [f1, f2, f3], full, 'f3')).toBe(f2);
    expect(sharedStart(f1, [f1, f2, phone('hr')], l, 'hr')).toBe(f2);
  });
});

describe('a person who may not use the number new chats are routed to', () => {
  /** The default is limited to others, and HR's line is the next one. */
  const f1 = phone('f1', { is_primary: true, access_restricted: true });
  const hr = phone('hr');
  const [f2, f3] = [phone('f2'), phone('f3')];
  const numbers = [f1, hr, f2, f3];
  const l = loads(
    { id: 'f1' },
    { id: 'f2', recent: 2 },
    { id: 'f3', recent: 1 }
  );
  const access = (...mine: string[]) =>
    accessTo(
      numbers,
      mine.map((config_id) => ({ config_id, user_id: 'me' })),
      'me',
      false
    );
  const phoneFor = (mine: string[], from = numbers) =>
    newChatPhone(from, 'openwa', access(...mine), { rule: null, loads: l })?.id;

  it('starts from the phone whose turn it is, not from a line of HR', () => {
    expect(newChatNumber(numbers, f1, access(), l).id).toBe('f3');
    expect(phoneFor([])).toBe('f3');
  });

  it('unless that line is their own, or the only one left', () => {
    expect(newChatNumber(numbers, f1, access('hr'), l).id).toBe('hr');
    expect(phoneFor(['hr'])).toBe('hr');
    expect(newChatNumber([f1, hr], f1, access(), l).id).toBe('hr');
    expect(phoneFor([], [f1, hr])).toBe('hr');
  });

  it('and a line that a rule names for the work keeps it', () => {
    expect(newChatNumber(numbers, hr, null, l).id).toBe('hr');
  });
});
