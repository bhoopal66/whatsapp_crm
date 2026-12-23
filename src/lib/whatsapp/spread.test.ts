import { describe, expect, it } from 'vitest';

import { GROUP_PACE, SLOW_GROUP_PACE } from '@/lib/submission-groups/pacing';

import {
  accessTo,
  groupTurn,
  leastBusy,
  newChatNumber,
  newChatPhone,
  nextGroupHost,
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
    last_group_at: null,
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
      last_group_at: '2026-12-22T09:00:00+00:00',
      linked_at: '2026-12-22T10:00:00+00:00',
    });
    expect(parsed.get('f1')).toEqual({
      today: 12,
      limit: 50,
      campaignLimit: 25,
      recent: 3,
      lastAt: Date.UTC(2026, 11, 22, 11),
      groups: 2,
      lastGroupAt: Date.UTC(2026, 11, 22, 9),
      linkedAt: Date.UTC(2026, 11, 22, 10),
    });
  });

  it('a campaign that is held to no limit has none', () => {
    expect(loads({ id: 'f1', campaign_limit: null }).get('f1')).toMatchObject({
      campaignLimit: null,
      lastAt: null,
      lastGroupAt: null,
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

describe('groupTurn: the phones make the groups one after another (476)', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  const LONG_LINKED = '2026-12-01T00:00:00Z';
  const SLOW_WEEK = '2026-12-20T00:00:00Z';
  const numbers = [phone('f1'), phone('f2'), phone('f3'), phone('f4')];
  const ids = (list: { id: string }[]) => list.map((n) => n.id);
  const turn = (...l: Record<string, unknown>[]) =>
    groupTurn(numbers, loads(...l), now);

  it('the one whose last group is longest ago first, one that made none before it', () => {
    const t = turn(
      { id: 'f1', last_group_at: '2026-12-23T11:00:00Z' },
      { id: 'f2', last_group_at: '2026-12-23T10:00:00Z' },
      { id: 'f3' },
      { id: 'f4', last_group_at: '2026-12-23T10:30:00Z' }
    );
    expect(ids(t.ready)).toEqual(['f3', 'f2', 'f4', 'f1']);
  });

  it('goes round: with twelve groups to make, each makes three', () => {
    const last: Record<string, string | null> = {
      f1: null,
      f2: null,
      f3: null,
      f4: null,
    };
    const made: string[] = [];
    for (let i = 0; i < 12; i++) {
      const { ready } = turn(
        ...Object.entries(last).map(([id, last_group_at]) => ({
          id,
          last_group_at,
        }))
      );
      made.push(ready[0].id);
      last[ready[0].id] = new Date(now.getTime() + i * 60_000).toISOString();
    }
    const round = ['f1', 'f2', 'f3', 'f4'];
    expect(made).toEqual([...round, ...round, ...round]);
  });

  it('when that is even, the one that was given the fewest, then the order given', () => {
    const none = { last_group_at: null };
    expect(
      ids(
        turn(
          { id: 'f1', groups: 2, ...none },
          { id: 'f2', groups: 1, ...none },
          { id: 'f3', groups: 1, ...none }
        ).ready
      )
    ).toEqual(['f2', 'f3', 'f1']);
  });

  it('leaves out one that is down, and one that takes no part', () => {
    const t = groupTurn(
      [
        phone('f1', { status: 'disconnected' }),
        phone('hr'),
        phone('f3', { provider: 'whapi' }),
      ],
      loads({ id: 'f1' }, { id: 'f3' }),
      now
    );
    expect(ids(t.ready)).toEqual(['f3']);
    expect(t.restsUntil).toBeNull();
  });

  it('one linked less than a day ago rests, and says until when', () => {
    const t = turn(
      { id: 'f1', linked_at: '2026-12-23T11:00:00Z' },
      { id: 'f2', linked_at: '2026-12-23T01:00:00Z' },
      { id: 'f3', linked_at: LONG_LINKED }
    );
    expect(ids(t.ready)).toEqual(['f3']);
    expect(ids(t.resting)).toEqual(['f2', 'f1']);
    expect(t.restsUntil).toEqual(new Date('2026-12-24T01:00:00Z'));
  });

  it('all keep the pace of the slowest that may be asked, not of one that rests', () => {
    const old = { id: 'f1', linked_at: LONG_LINKED };
    expect(turn(old, { id: 'f2', linked_at: SLOW_WEEK }).pace).toEqual(
      SLOW_GROUP_PACE
    );
    expect(
      turn(old, { id: 'f2', linked_at: '2026-12-23T11:00:00Z' }).pace
    ).toEqual(GROUP_PACE);
  });

  it('nextGroupHost: the first of them, else the one that is done resting first', () => {
    const resting = { id: 'f1', linked_at: '2026-12-23T11:00:00Z' };
    const later = { id: 'f2', linked_at: '2026-12-23T11:30:00Z' };
    const host = (...l: Record<string, unknown>[]) =>
      nextGroupHost(numbers, loads(...l), now)?.id ?? null;
    expect(host(resting, { id: 'f3', groups: 9 })).toBe('f3');
    expect(host(later, resting)).toBe('f1');
    expect(host({ id: 'hr' })).toBeNull();
    // New work is not shared.
    expect(nextGroupHost(numbers, null, now)).toBeNull();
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
