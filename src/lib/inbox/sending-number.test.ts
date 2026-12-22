import { describe, it, expect } from 'vitest';

import { parseNumberLoads } from '@/lib/whatsapp/spread';

import { lastSentFrom, predictSendingNumber } from './sending-number';

const n = (
  id: string,
  provider: 'whapi' | 'meta' | 'openwa',
  is_primary = false,
  status = 'connected'
) => ({ id, provider, is_primary, status });

const whapiA = n('whapi-a', 'whapi');
const whapiB = n('whapi-b', 'whapi', true, 'disconnected');
const meta = n('meta', 'meta');
const numbers = [meta, whapiA, whapiB];
const whapiBUp = n('whapi-b', 'whapi', true);

describe('predictSendingNumber', () => {
  it("a person's pin wins over the chat's number", () => {
    expect(
      predictSendingNumber(numbers, {
        send_channel_id: 'meta',
        channel_id: 'whapi-a',
      })
    ).toBe(meta);
  });

  it("follows the customer: the chat's own number when not pinned", () => {
    expect(
      predictSendingNumber(numbers, {
        send_channel_id: null,
        channel_id: 'whapi-a',
      })
    ).toBe(whapiA);
  });

  it('a pin to a number that no longer exists falls through', () => {
    expect(
      predictSendingNumber(numbers, {
        send_channel_id: 'deleted',
        channel_id: 'whapi-a',
      })
    ).toBe(whapiA);
  });

  it('a chat with no number falls back to the default number', () => {
    expect(predictSendingNumber([meta, whapiA, whapiBUp], {})).toBe(whapiBUp);
  });

  it('or to the one standing in for it while it is disconnected', () => {
    expect(predictSendingNumber(numbers, {})).toBe(whapiA);
    // Nothing else is connected: the default, and the warning it brings.
    expect(predictSendingNumber([meta, whapiB], {})).toBe(whapiB);
  });

  it('then to a Whapi number rather than the oldest (Meta) one', () => {
    const noDefault = [meta, whapiA];
    expect(predictSendingNumber(noDefault, { channel_id: null })).toBe(whapiA);
  });

  it('then to the oldest', () => {
    expect(predictSendingNumber([meta], {})).toBe(meta);
  });

  it('knows nothing without numbers', () => {
    expect(predictSendingNumber([], { channel_id: 'whapi-a' })).toBeNull();
  });

  it('reports the disconnected number the reply would use', () => {
    // The Settings screen and the health monitor keep `status` current;
    // the inbox warns off it.
    expect(
      predictSendingNumber(numbers, { channel_id: 'whapi-b' })?.status
    ).toBe('disconnected');
  });
});

describe('predictSendingNumber while the phones share new chats (466)', () => {
  const f1 = n('f1', 'whapi', true);
  const f2 = n('f2', 'whapi');
  const f3 = n('f3', 'openwa');
  const all = [meta, f1, f2, f3];
  const loads = parseNumberLoads({
    on: true,
    numbers: ['f1', 'f2', 'f3'].map((id, i) => ({
      id,
      today: [9, 1, 4][i],
      recent: [9, 1, 4][i],
      limit: 50,
    })),
  });
  const writer = (allocations: { config_id: string; user_id: string }[]) => ({
    userId: 'me',
    isAdmin: false,
    allocations,
  });
  const next = (
    numbers = all,
    chat = {},
    allocations: { config_id: string; user_id: string }[] = [],
    ruleId: string | null = null
  ) =>
    predictSendingNumber(numbers, chat, {
      writer: writer(allocations),
      loads,
      ruleId,
    })?.id;

  it('a chat with no number starts from the one whose turn it is', () => {
    expect(next()).toBe('f2');
    expect(next(all, {}, [{ config_id: 'f2', user_id: 'other' }])).toBe('f3');
    const down = all.map((x) =>
      x.id === 'f2' ? { ...x, status: 'disconnected' } : x
    );
    expect(next(down)).toBe('f3');
  });

  it('any other keeps its own', () => {
    expect(next(all, { channel_id: 'f1' })).toBe('f1');
    expect(next(all, { send_channel_id: 'f1' })).toBe('f1');
  });

  it('goes on from the same gateway when the number the customer wrote to is gone', () => {
    // Not from whichever starts new chats: the server takes it for a chat
    // that goes on.
    expect(next(all, { wrote_on: 'whapi' })).toBe('f1');
    expect(next(all, { wrote_on: 'whapi', last_sent_id: 'f2' })).toBe('f2');
    expect(next(all, { wrote_on: 'whapi', last_sent_id: 'f3' })).toBe('f1');
    expect(next(all, { wrote_on: 'openwa' })).toBe('f3');
    expect(next(all, { wrote_on: 'openwa', channel_id: 'f2' })).toBe('f2');
    expect(next([meta, f1, f2], { wrote_on: 'openwa' })).toBe('f2');
    // The customer never wrote: the number our last message went out from.
    expect(next(all, { last_sent_id: 'f3' })).toBe('f3');
  });

  it('the official number as the default does its own work', () => {
    const numbers = [n('meta', 'meta', true), { ...f1, is_primary: false }, f2];
    expect(next(numbers)).toBe('meta');
  });

  it('a rule for the chats staff start names it', () => {
    expect(next(all, {}, [], 'f1')).toBe('f1');
    expect(next(all, {}, [], 'meta')).toBe('meta');
    expect(next(all, { channel_id: 'f3' }, [], 'f1')).toBe('f3');
    // Not theirs to use.
    expect(next(all, {}, [{ config_id: 'f1', user_id: 'other' }], 'f1')).toBe(
      'f2'
    );
    // Since removed.
    expect(next(all, {}, [], 'gone')).toBe('f2');
  });

  it('is the default until the figures are there', () => {
    const start = {
      writer: { ...writer([]), allocations: null },
      loads: null,
      ruleId: null,
    };
    expect(predictSendingNumber(all, {}, start)?.id).toBe('f1');
  });

  it("without sharing it is the writer's own number", () => {
    const start = {
      writer: writer([{ config_id: 'f3', user_id: 'me' }]),
      loads: null,
      ruleId: null,
    };
    expect(predictSendingNumber(all, {}, start)?.id).toBe('f3');
  });
});

describe('lastSentFrom', () => {
  const m = (channel_id: string | null, over = {}) => ({
    conversation_id: 'c1',
    sender_type: 'agent',
    status: 'sent',
    channel_id,
    ...over,
  });

  it('is the number of the newest message that went out', () => {
    expect(
      lastSentFrom(
        [
          m('a'),
          m('b', { sender_type: 'bot' }),
          m('c', { status: 'failed' }),
          m('d', { sender_type: 'customer' }),
          m('e', { conversation_id: 'c2' }),
          // On its way: the bubble has no number yet.
          m(null, { status: 'sending' }),
        ],
        'c1'
      )
    ).toBe('b');
  });

  it('is none in a chat nothing went out in', () => {
    expect(lastSentFrom([], 'c1')).toBeNull();
    expect(lastSentFrom([m('a', { status: 'failed' })], 'c1')).toBeNull();
    expect(lastSentFrom([m('a')], null)).toBeNull();
  });
});

describe('predictSendingNumber — OpenWA (migration 144)', () => {
  const openwa = n('openwa', 'openwa');

  it('falls back to a linked device before the Meta number, like primaryChannel', () => {
    expect(predictSendingNumber([meta, openwa], {})).toBe(openwa);
  });

  it('still prefers a Whapi number over OpenWA, as before 144', () => {
    expect(predictSendingNumber([meta, openwa, whapiA], {})).toBe(whapiA);
  });
});
