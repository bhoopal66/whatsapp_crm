import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { CompanyChatRefusal } from '@/lib/whatsapp/company-chat-send';

import { HOLDING_TEXT_DEFAULT, runHoldingReplies } from './holding';

const claim = (id: string, text: string | null = null) => ({
  id,
  account_id: 'acc',
  conversation_id: `c-${id}`,
  contact_id: `k-${id}`,
  claimed_at: '2026-12-18T06:00:00Z',
  text,
});

function admin(
  claims: unknown[],
  handoff: { data: unknown; error: unknown } = { data: null, error: null }
) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const queue = [...claims];
  const db = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'morning_brief_holding_claim')
        return { data: queue.shift() ?? null, error: null };
      if (fn === 'morning_brief_holding_handoff') return handoff;
      return { data: true, error: null };
    }),
  } as unknown as SupabaseClient;
  return { db, calls };
}

const base = {
  now: () => new Date('2026-12-18T06:00:00Z'),
};

describe('runHoldingReplies', () => {
  it('sends the workspace words, else the built-in ones, and finishes each', async () => {
    const { db, calls } = admin([
      claim('a', 'We will call you soon.'),
      claim('b'),
      null,
    ]);
    const sendToChat = vi.fn(async () => ({
      outcome: 'sent' as const,
      via: 'text' as const,
      providerMessageId: null,
      messageId: null,
    }));
    expect(await runHoldingReplies(db, { ...base, sendToChat })).toEqual({
      sent: 2,
      failed: 0,
    });
    expect(
      (sendToChat.mock.calls as unknown as [unknown, { text: string }][]).map(
        (c) => c[1].text
      )
    ).toEqual(['We will call you soon.', HOLDING_TEXT_DEFAULT]);
    expect(
      calls
        .filter((c) => c.fn === 'morning_brief_holding_finish')
        .map((c) => c.args.p_outcome)
    ).toEqual(['sent', 'sent']);
  });

  it('settles a refused one as failed and an unclear one as unconfirmed', async () => {
    const { db, calls } = admin([claim('a'), claim('b'), null]);
    let k = 0;
    const out = await runHoldingReplies(db, {
      ...base,
      sendToChat: async () => {
        k += 1;
        if (k === 1) throw new CompanyChatRefusal('opted_out');
        throw new Error('socket hang up');
      },
    });
    expect(out).toEqual({ sent: 0, failed: 2 });
    expect(
      calls
        .filter((c) => c.fn === 'morning_brief_holding_finish')
        .map((c) => [c.args.p_outcome, c.args.p_reason])
    ).toEqual([
      ['failed', 'opted_out'],
      ['unconfirmed', 'error'],
    ]);
  });
});

describe('the hand-off before the gateway', () => {
  it('asks with the words that go out, and passes the answer on', async () => {
    const cases = [
      { rpc: { data: null, error: null }, stop: null },
      { rpc: { data: 'lost', error: null }, stop: { outcome: 'lost' } },
      {
        rpc: { data: 'answered', error: null },
        stop: { outcome: 'held', reason: 'answered' },
      },
      {
        rpc: { data: null, error: { code: '57014' } },
        stop: { outcome: 'held', reason: 'lookup_failed' },
      },
    ];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const { rpc, stop } of cases) {
      const { db, calls } = admin([claim('a', ' We will call you. ')], rpc);
      const stops: unknown[] = [];
      const out = await runHoldingReplies(db, {
        ...base,
        sendToChat: async (_db, message) => {
          expect(message.text).toBe('We will call you.');
          const answer = await message.handOff();
          stops.push(answer);
          return (
            answer ?? {
              outcome: 'sent' as const,
              via: 'text' as const,
              providerMessageId: null,
              messageId: null,
            }
          );
        },
      });
      expect(stops).toEqual([stop]);
      // A "no" is no failure of the gateway.
      expect(out).toEqual({ sent: stop ? 0 : 1, failed: 0 });
      expect(
        calls.find((c) => c.fn === 'morning_brief_holding_handoff')?.args
      ).toEqual({
        p_id: 'a',
        p_claimed_at: '2026-12-18T06:00:00Z',
        p_text: 'We will call you.',
        p_now: '2026-12-18T06:00:00.000Z',
      });
    }
    errors.mockRestore();
  });
});

describe('the Settings placeholder', () => {
  it('shows the text that is sent when none is saved', async () => {
    const en = (await import('../../../messages/en.json')).default;
    expect(en.StaffAlerts.morningBriefAgent.holding.textDefault).toBe(
      HOLDING_TEXT_DEFAULT
    );
  });
});
