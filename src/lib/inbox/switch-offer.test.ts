import { describe, expect, it } from 'vitest';

import type { AccountNumber } from '@/hooks/use-whatsapp-numbers';

import {
  downNumberOf,
  maySwitchNumber,
  numbersToSwitchTo,
  switchOffer,
} from './switch-offer';

function num(id: string, extra: Partial<AccountNumber> = {}): AccountNumber {
  return {
    id,
    provider: 'whapi',
    label: id,
    waba_id: null,
    phone_number_id: `pn-${id}`,
    is_primary: false,
    status: 'connected',
    is_personal: false,
    user_id: null,
    access_restricted: false,
    ...extra,
  };
}

const F1 = num('f1', { is_primary: true, status: 'disconnected' });
const F2 = num('f2');
const F3 = num('f3', { provider: 'openwa' });
const F4 = num('f4', { provider: 'openwa' });
const META = num('meta', { provider: 'meta' });
const ALL = [META, F1, F2, F3, F4];
const on = (user_id: string, ...ids: string[]) =>
  ids.map((config_id) => ({ config_id, user_id }));
const OTHERS = on('someone-else', 'f1', 'f2', 'f3');
const offer = (
  allocations: ReturnType<typeof on> | null,
  isAdmin = false,
  numbers = ALL,
  downId = 'f1'
) =>
  numbersToSwitchTo(numbers, downId, {
    userId: 'me',
    isAdmin,
    allocations,
  }).map((n) => n.id);

describe('numbersToSwitchTo', () => {
  it("offers the person's own phone numbers first, then shared ones", () => {
    expect(offer([...OTHERS, ...on('me', 'f1', 'f3')])).toEqual(['f3', 'f4']);
    expect(offer([...OTHERS, ...on('me', 'f3', 'f2')])).toEqual([
      'f2',
      'f3',
      'f4',
    ]);
  });

  it('never offers a number the person may not use', () => {
    expect(offer(OTHERS)).toEqual(['f4']);
    expect(offer(OTHERS, true)).toEqual(['f2', 'f3', 'f4']);
  });

  it('never offers a disconnected or a personal number, or the same one', () => {
    const mine = num('mine', {
      provider: 'openwa',
      is_personal: true,
      user_id: 'me',
    });
    expect(
      offer([], false, [F1, { ...F2, status: 'disconnected' }, mine])
    ).toEqual([]);
    // The send was just refused, whatever the stored status still says.
    expect(offer([], false, [{ ...F1, status: 'connected' }])).toEqual([]);
  });

  it('offers phone numbers for a Meta number too, never the other way', () => {
    expect(offer(OTHERS, true, ALL.slice(0, 3), 'meta')).toEqual(['f2']);
    expect(offer(OTHERS, true, [META, F1])).toEqual([]);
  });

  it('offers nothing until it is known who may use what', () => {
    expect(offer(null)).toEqual([]);
  });
});

describe('downNumberOf', () => {
  const answer = {
    error: 'WhatsApp API error: not authorised',
    code: 'whatsapp_error',
    retryable: true,
    down_channel_id: 'f1',
    conversation_id: 'chat',
  };

  it('reads the number and the chat from the refusal', () => {
    expect(downNumberOf(502, answer)).toEqual({
      channelId: 'f1',
      conversationId: 'chat',
    });
  });

  it('reads nothing from an answer after which the message may be out', () => {
    expect(downNumberOf(502, { ...answer, retryable: false })).toBeNull();
    expect(downNumberOf(502, { ...answer, retryable: 'true' })).toBeNull();
    expect(downNumberOf(500, answer)).toBeNull();
    expect(downNumberOf(200, answer)).toBeNull();
  });

  it('reads nothing when the number or the chat is missing', () => {
    expect(downNumberOf(502, { ...answer, down_channel_id: '' })).toBeNull();
    expect(downNumberOf(502, { ...answer, down_channel_id: 7 })).toBeNull();
    expect(
      downNumberOf(502, { ...answer, conversation_id: undefined })
    ).toBeNull();
    expect(downNumberOf(502, null)).toBeNull();
    expect(downNumberOf(502, '<html>Bad gateway</html>')).toBeNull();
  });
});

describe('maySwitchNumber', () => {
  const me = {
    role: 'agent',
    isPersonalChat: false,
    shareOnly: false,
  } as const;

  it('asks only someone who may write in a company chat of theirs', () => {
    expect(maySwitchNumber(me)).toBe(true);
    expect(maySwitchNumber({ ...me, role: 'viewer' })).toBe(false);
    expect(maySwitchNumber({ ...me, role: null })).toBe(false);
    expect(maySwitchNumber({ ...me, isPersonalChat: true })).toBe(false);
    expect(maySwitchNumber({ ...me, shareOnly: true })).toBe(false);
  });
});

describe('switchOffer', () => {
  const ask = (p: Partial<Parameters<typeof switchOffer>[0]> = {}) =>
    switchOffer({
      allowed: true,
      numbers: ALL,
      downId: 'f1',
      writer: { userId: 'me', isAdmin: true, allocations: [] },
      ...p,
    });

  it('names the number that is down and offers the rest, best first', () => {
    const offer = ask();
    expect(offer?.downName).toBe('f1');
    expect(offer?.numbers.map((n) => n.id)).toEqual(['f2', 'f3', 'f4']);
  });

  it('never offers a number that already refused this message', () => {
    // f1 still reads connected: its stored status lags behind the phone.
    const numbers = [{ ...F1, status: 'connected' }, F2, F3];
    const second = ask({ numbers, downId: 'f2', refused: ['f1', 'f2'] });
    expect(second?.numbers.map((n) => n.id)).toEqual(['f3']);
    expect(
      ask({ numbers, downId: 'f3', refused: ['f1', 'f2', 'f3'] })
    ).toBeNull();
  });

  it('asks nothing without permission, numbers or a known down number', () => {
    expect(ask({ allowed: false })).toBeNull();
    expect(ask({ numbers: null })).toBeNull();
    expect(ask({ numbers: [F1, META] })).toBeNull();
    expect(ask({ downId: 'deleted' })).toBeNull();
    expect(
      ask({ writer: { userId: 'me', isAdmin: true, allocations: null } })
    ).toBeNull();
  });
});
