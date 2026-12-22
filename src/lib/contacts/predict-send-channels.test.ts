import { describe, expect, it } from 'vitest';

import type { AccountNumber, NewChatStart } from '@/hooks/use-whatsapp-numbers';

import { parseNumberLoads } from '@/lib/whatsapp/spread';

import { predictSendChannels as predict } from './predict-send-channels';

function num(
  id: string,
  provider: 'whapi' | 'meta' | 'openwa',
  is_primary = false
): AccountNumber {
  return {
    id,
    provider,
    label: id,
    waba_id: null,
    phone_number_id: `pn-${id}`,
    is_primary,
    status: 'connected',
    is_personal: false,
    user_id: null,
    access_restricted: false,
  };
}

const NONE = { pin: null, home: null, lastPhone: null };
type Thread = Parameters<typeof predict>[1];

/** A person allocated to `mine`, where `others` are somebody else's. */
const writer = (mine: string[], others: string[] = [], isAdmin = false) => ({
  userId: 'me',
  isAdmin,
  allocations: [
    ...mine.map((config_id) => ({ config_id, user_id: 'me' })),
    ...others.map((config_id) => ({ config_id, user_id: 'someone-else' })),
  ],
});
const NOBODY = writer([]);

const predictSendChannels = (
  list: AccountNumber[],
  thread: Partial<Thread>,
  w: ReturnType<typeof writer>,
  start: Partial<NewChatStart> = {}
) =>
  predict(list, { ...NONE, ...thread }, w, {
    loads: null,
    ruleId: null,
    ...start,
  });

describe('predictSendChannels', () => {
  it('predicts nothing with no numbers', () => {
    expect(predictSendChannels([], NONE, NOBODY)).toEqual({
      messageChannel: null,
      templateChannel: null,
    });
  });

  it('splits by kind: message on Whapi, template on Meta', () => {
    const list = [num('meta', 'meta', true), num('w1', 'whapi')];
    const p = predictSendChannels(list, NONE, NOBODY);
    expect(p.messageChannel?.id).toBe('w1');
    expect(p.templateChannel?.id).toBe('meta');
  });

  it('falls back to the primary number when a kind is not connected', () => {
    const list = [num('w1', 'whapi'), num('w2', 'whapi', true)];
    const p = predictSendChannels(list, NONE, NOBODY);
    expect(p.templateChannel?.id).toBe('w2');
  });

  it('puts a plain message on OpenWA when there is no Whapi number', () => {
    // A Meta primary would refuse free-form text outside the 24h window.
    const r = predictSendChannels(
      [num('m', 'meta', true), num('o', 'openwa')],
      NONE,
      NOBODY
    );
    expect(r.messageChannel?.id).toBe('o');
    expect(r.templateChannel?.id).toBe('m');
  });

  it('keeps a plain message on Whapi when both linked kinds exist', () => {
    const r = predictSendChannels(
      [num('o', 'openwa', true), num('w', 'whapi'), num('m', 'meta')],
      NONE,
      NOBODY
    );
    expect(r.messageChannel?.id).toBe('w');
  });

  it('falls back to the first number when none is primary', () => {
    const list = [num('w1', 'whapi'), num('w2', 'whapi')];
    expect(predictSendChannels(list, NONE, NOBODY).templateChannel?.id).toBe(
      'w1'
    );
  });

  it("prefers the thread's own number, then one I am allocated to", () => {
    const list = [
      num('w1', 'whapi', true),
      num('w2', 'whapi'),
      num('w3', 'whapi'),
    ];
    expect(
      predictSendChannels(list, { pin: null, home: 'w3' }, writer(['w2']))
        .messageChannel?.id
    ).toBe('w3');
    expect(
      predictSendChannels(list, NONE, writer(['w2'])).messageChannel?.id
    ).toBe('w2');
    expect(
      predictSendChannels(list, { pin: null, home: 'gone' }, NOBODY)
        .messageChannel?.id
    ).toBe('w1');
  });

  it('a pin wins for its own kind but not for the other connected kind', () => {
    const list = [
      num('w1', 'whapi', true),
      num('w2', 'whapi'),
      num('m', 'meta'),
    ];
    const p = predictSendChannels(list, { pin: 'w2', home: 'w1' }, NOBODY);
    expect(p.messageChannel?.id).toBe('w2');
    expect(p.templateChannel?.id).toBe('m');
  });

  it('a pin wins for a kind that is not connected at all', () => {
    const list = [num('w1', 'whapi', true), num('w2', 'whapi')];
    const p = predictSendChannels(list, { pin: 'w2', home: null }, NOBODY);
    expect(p.templateChannel?.id).toBe('w2');
  });

  it('ignores a pin to a number that is no longer listed', () => {
    const list = [num('w1', 'whapi', true), num('m', 'meta')];
    const p = predictSendChannels(list, { pin: 'gone', home: null }, NOBODY);
    expect(p.messageChannel?.id).toBe('w1');
    expect(p.templateChannel?.id).toBe('m');
  });

  describe('which phone a plain message starts from', () => {
    const f1 = num('f1', 'whapi', true);
    const list = [
      num('m', 'meta'),
      f1,
      num('f2', 'whapi'),
      num('f3', 'openwa'),
      num('f4', 'openwa'),
    ];
    const taken = ['f1', 'f2', 'f3'];
    const from = (
      w: ReturnType<typeof writer>,
      thread: Partial<Thread> = NONE,
      numbers = list,
      start: Partial<NewChatStart> = {}
    ) => predictSendChannels(numbers, thread, w, start).messageChannel?.id;

    it('their own, also on the other gateway, not the default', () => {
      expect(from(writer(['f3'], taken))).toBe('f3');
    });

    it('a shared one for a person on no number, the default for an admin', () => {
      expect(from(writer([], taken))).toBe('f4');
      expect(from(writer([], taken, true))).toBe('f1');
    });

    it("the chat's own phone stays, on either gateway, even while down", () => {
      const down = list.map((c) =>
        c.id === 'f3' ? { ...c, status: 'disconnected' } : c
      );
      const thread = { pin: null, home: 'f3' };
      expect(from(writer(['f2'], taken), thread, down)).toBe('f3');
      expect(from(writer(['f2'], taken), { pin: 'f3', home: 'f1' })).toBe('f3');
    });

    it('a new chat skips a disconnected number', () => {
      const down = [
        list[0],
        { ...f1, status: 'disconnected' },
        ...list.slice(2),
      ];
      expect(from(writer(['f1', 'f3'], taken), NONE, down)).toBe('f3');
      expect(from(writer(['f1'], taken), NONE, down)).toBe('f4');
      expect(from(writer([], taken, true), NONE, down)).toBe('f2');
    });

    const loads = parseNumberLoads({
      on: true,
      numbers: ['f1', 'f2', 'f3', 'f4'].map((id, i) => ({
        id,
        today: [5, 2, 1, 3][i],
        recent: [5, 2, 1, 3][i],
        limit: 50,
      })),
    });

    it('while the phones share new chats, the one whose turn it is (466)', () => {
      const next = (
        w: ReturnType<typeof writer>,
        thread: Partial<Thread> = NONE,
        numbers = list
      ) => from(w, thread, numbers, { loads });
      expect(next(writer([]))).toBe('f3');
      // Of their own and the ones open to all; an admin's are all of them.
      expect(next(writer(['f1'], ['f2', 'f3']))).toBe('f4');
      expect(next(writer([], ['f2', 'f3'], true))).toBe('f3');
      // A chat there is keeps its number.
      expect(next(writer([]), { home: 'f1' })).toBe('f1');
      expect(next(writer([]), { pin: 'f1' })).toBe('f1');
      // On the official number: a plain message needs a phone, and the chat
      // keeps the one it went over before.
      expect(next(writer([]), { home: 'm' })).toBe('f3');
      expect(next(writer([]), { home: 'm', lastPhone: 'f2' })).toBe('f2');
      expect(next(writer([], ['f2']), { home: 'm', lastPhone: 'f2' })).toBe(
        'f3'
      );
      const down = list.map((c) =>
        c.id === 'f2' ? { ...c, status: 'disconnected' } : c
      );
      expect(next(writer([]), { home: 'm', lastPhone: 'f2' }, down)).toBe('f3');
    });

    it('a rule for the chats staff start names it, shared or not', () => {
      const ruled = (
        w: ReturnType<typeof writer>,
        ruleId: string,
        thread: Partial<Thread> = NONE
      ) => [
        from(w, thread, list, { ruleId }),
        from(w, thread, list, { ruleId, loads }),
      ];
      expect(ruled(writer([]), 'f4')).toEqual(['f4', 'f4']);
      // Not theirs to use: their own.
      expect(ruled(writer(['f2'], ['f4']), 'f4')).toEqual(['f2', 'f2']);
      // The official number takes no plain message in a new chat.
      expect(ruled(writer([]), 'm')).toEqual(['f1', 'f3']);
      // It is about new chats only.
      expect(ruled(writer([]), 'f4', { home: 'f1' })).toEqual(['f1', 'f1']);
    });
  });
});
