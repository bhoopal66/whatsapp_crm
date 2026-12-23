import { describe, expect, it } from 'vitest';

import { CampaignNumbers } from './broadcast-numbers';
import type { WhatsAppChannel } from './channels';
import type { NumberLoad } from './spread';

const phone = (id: string, over: Partial<WhatsAppChannel> = {}) =>
  ({
    id,
    provider: 'openwa',
    status: 'connected',
    ...over,
  }) as WhatsAppChannel;
const load = (over: Partial<NumberLoad> = {}): NumberLoad => ({
  today: 0,
  limit: 50,
  campaignLimit: 25,
  recent: 0,
  lastAt: null,
  groups: 0,
  lastGroupAt: null,
  linkedAt: null,
  ...over,
});
const [f1, f2, f3] = [phone('f1'), phone('f2'), phone('f3')];
const shared = (loads: Record<string, Partial<NumberLoad>>) =>
  new CampaignNumbers({
    channel: f1,
    shared: {
      phones: [f1, f2, f3].filter((p) => p.id in loads),
      loads: new Map(Object.entries(loads).map(([id, l]) => [id, load(l)])),
    },
  });
/**
 * Which number each of `n` messages goes out from, new chats unless said
 * otherwise. Stops with the campaign.
 */
const send = (numbers: CampaignNumbers, n: number, newChat = true) => {
  const from: string[] = [];
  for (let i = 0; i < n; i++) {
    const next = numbers.next(newChat);
    if (!next) break;
    numbers.used(next, newChat);
    from.push(next.id);
  }
  return from;
};
const tally = (ids: string[]) =>
  Object.fromEntries(
    [...new Set(ids)]
      .sort()
      .map((id) => [id, ids.filter((x) => x === id).length])
  );

describe('CampaignNumbers', () => {
  it('takes the phones in turn, and evens out what they did before', () => {
    expect(send(shared({ f1: {}, f2: {}, f3: {} }), 6)).toEqual([
      'f1',
      'f2',
      'f3',
      'f1',
      'f2',
      'f3',
    ]);
    const busy = send(
      shared({ f1: { today: 4, recent: 4 }, f2: {}, f3: {} }),
      5
    );
    expect(tally(busy)).toEqual({ f2: 3, f3: 2 });
  });

  it('stops at half of each daily limit: the rest is for staff', () => {
    const numbers = shared({
      f1: { today: 20, recent: 20 },
      f2: { today: 0 },
      // Set up last week.
      f3: { limit: 10, campaignLimit: 5 },
    });
    expect(tally(send(numbers, 1000))).toEqual({ f1: 5, f2: 25, f3: 5 });
    expect(numbers.next(true)).toBeNull();
  });

  it('and only new chats count: a customer who wrote last is no new chat', () => {
    const numbers = shared({ f1: { today: 25 }, f2: { today: 25 } });
    expect(numbers.next(true)).toBeNull();
    // Still in turn.
    expect(tally(send(numbers, 60, false))).toEqual({ f1: 30, f2: 30 });
    expect(numbers.next(true)).toBeNull();
  });

  it('a message that was refused takes its turn, not a new chat', () => {
    const numbers = shared({ f1: {}, f2: {} });
    for (let i = 0; i < 40; i++) numbers.used(numbers.next(true)!, false);
    expect(tally(send(numbers, 1000))).toEqual({ f1: 25, f2: 25 });
  });

  it('goes on past it while campaigns are held to no limit', () => {
    const numbers = shared({
      f1: { campaignLimit: null },
      f2: { campaignLimit: null },
    });
    expect(tally(send(numbers, 200))).toEqual({ f1: 100, f2: 100 });
  });

  it('leaves out a number that failed', () => {
    const numbers = shared({ f1: {}, f2: {}, f3: {} });
    numbers.drop(f1);
    expect(tally(send(numbers, 4))).toEqual({ f2: 2, f3: 2 });
    numbers.drop(f2);
    numbers.drop(f3);
    expect(numbers.next(true)).toBeNull();
  });

  it('keeps a customer on the number of their chat while it may', () => {
    const numbers = shared({
      f1: { today: 24, recent: 24 },
      f2: {},
      f3: {},
    });
    const next = (newChat: boolean) => {
      const { id } = numbers.next(newChat, 'f1')!;
      numbers.used(
        [f1, f2, f3].find((p) => p.id === id)!,
        newChat
      );
      return id;
    };
    expect(next(true)).toBe('f1');
    // Its half of the day is used: the others start the rest.
    expect(next(true)).toBe('f2');
    expect(next(false)).toBe('f1');
    numbers.drop(f1);
    expect(next(false)).toBe('f3');
    // A number that takes no part (limited to some people, removed).
    expect(numbers.next(true, 'hr')?.id).toBe('f2');
  });

  it('one at its daily limit starts no chat, and goes on with those it has', () => {
    const numbers = shared({ f1: {}, f2: {}, f3: {} });
    numbers.startsNoMore(f1);
    expect(tally(send(numbers, 4))).toEqual({ f2: 2, f3: 2 });
    expect(numbers.next(true, 'f1')?.id).not.toBe('f1');
    expect(numbers.next(false, 'f1')?.id).toBe('f1');
    numbers.startsNoMore(f2);
    numbers.startsNoMore(f3);
    expect(numbers.next(true)).toBeNull();
    expect(numbers.next(false, 'f2')?.id).toBe('f2');
  });

  it('leaves out every number of a gateway that is down', () => {
    const whapi = phone('w1', { provider: 'whapi' });
    const numbers = new CampaignNumbers({
      channel: f1,
      shared: {
        phones: [f1, f2, whapi],
        loads: new Map(['f1', 'f2', 'w1'].map((id) => [id, load()])),
      },
    });
    numbers.drop(f1, true);
    expect(tally(send(numbers, 3))).toEqual({ w1: 3 });
  });

  it('is the one number alone when nothing is shared, connected or not', () => {
    const down = phone('f1', { status: 'disconnected' });
    const numbers = new CampaignNumbers({ channel: down, shared: null });
    expect(tally(send(numbers, 60))).toEqual({ f1: 60 });
    numbers.startsNoMore(down);
    expect(numbers.next(true)).toBeNull();
    expect(numbers.next(false)?.id).toBe('f1');
    numbers.drop(down);
    expect(numbers.next(false)).toBeNull();
  });
});
