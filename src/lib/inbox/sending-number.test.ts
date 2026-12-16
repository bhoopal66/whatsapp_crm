import { describe, it, expect } from 'vitest';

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
