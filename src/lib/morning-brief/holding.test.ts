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

function admin(claims: unknown[]) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const queue = [...claims];
  const db = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'morning_brief_holding_claim')
        return { data: queue.shift() ?? null, error: null };
      return { data: true, error: null };
    }),
  } as unknown as SupabaseClient;
  return { db, calls };
}

const base = {
  now: () => new Date('2026-12-18T06:00:00Z'),
  sleep: async () => {},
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

describe('the Settings placeholder', () => {
  it('shows the text that is sent when none is saved', async () => {
    const en = (await import('../../../messages/en.json')).default;
    expect(en.StaffAlerts.morningBriefAgent.holding.textDefault).toBe(
      HOLDING_TEXT_DEFAULT
    );
  });
});
