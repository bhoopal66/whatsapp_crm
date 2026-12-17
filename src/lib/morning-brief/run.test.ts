import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

import { firstName, runMorningBriefs, type MorningBriefClaim } from './run';
import type { BuiltBrief } from './types';

const claim = (over: Partial<MorningBriefClaim> = {}): MorningBriefClaim => ({
  send_id: 's1',
  account_id: 'acc',
  user_id: 'u1',
  full_name: 'Sara Ahmed',
  phone: '971500000000',
  local_date: '2026-12-18',
  time_zone: 'Asia/Dubai',
  ...over,
});

const brief: BuiltBrief = {
  items: [],
  today: [],
  contactIds: [],
  aiUsed: false,
};

function admin(claims: (MorningBriefClaim | null)[]) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const queue = [...claims];
  const db = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'morning_brief_claim')
        return { data: queue.shift() ?? null, error: null };
      return { data: 'sent', error: null };
    }),
  } as unknown as SupabaseClient;
  return { db, calls };
}

const channel = {
  id: 'ch1',
  accountId: 'acc',
  provider: 'whapi',
  label: 'Office',
  phoneNumberId: '97150',
  status: 'connected',
  isPersonal: false,
  createdAt: '2026-01-02',
} as unknown as WhatsAppChannel;

const base = {
  now: () => new Date('2026-12-18T05:01:00Z'),
  sleep: async () => undefined,
  loadChannels: async () => [channel],
  loadAutomation: async () => null,
  appUrl: 'https://crm.example.com',
};

describe('runMorningBriefs', () => {
  it('builds, keeps and sends, and logs counts only', async () => {
    const { db, calls } = admin([claim(), null]);
    const store = vi.fn(async () => 'b1');
    const send = vi.fn(async () => ({
      outcome: 'sent' as const,
      text: 'x',
      messageId: 'm1',
    }));
    const out = await runMorningBriefs(db, {
      ...base,
      build: async () => brief,
      store,
      send,
    });
    expect(out).toEqual({ built: 1, sent: 1, failed: 0 });
    expect(store).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    const req = (
      send.mock.calls[0] as unknown as [{ messageText: string; phone: string }]
    )[0];
    expect(req.messageText).toContain('Good morning Sara');
    const finish = calls.find((c) => c.fn === 'staff_alert_finish')!;
    expect(finish.args.p_outcome).toBe('sent');
    expect(finish.args.p_message_text).toBe(
      'Morning brief: 0 urgent, 0 high, 0 regular, 0 today; from Office'
    );
  });

  it('keeps the brief of somebody without a number and sends nothing', async () => {
    const { db, calls } = admin([claim({ phone: null }), null]);
    const send = vi.fn();
    const out = await runMorningBriefs(db, {
      ...base,
      build: async () => brief,
      store: async () => 'b1',
      send,
    });
    expect(out).toEqual({ built: 1, sent: 0, failed: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(calls.some((c) => c.fn === 'staff_alert_finish')).toBe(false);
  });

  it('fails one person whose brief could not be built and goes on', async () => {
    const { db, calls } = admin([
      claim(),
      claim({ send_id: 's2', user_id: 'u2' }),
      null,
    ]);
    let first = true;
    const out = await runMorningBriefs(db, {
      ...base,
      build: async () => {
        if (first) {
          first = false;
          throw new Error('boom');
        }
        return brief;
      },
      store: async () => 'b1',
      send: async () => ({
        outcome: 'sent' as const,
        text: 'x',
        messageId: 'm1',
      }),
    });
    expect(out).toEqual({ built: 1, sent: 1, failed: 1 });
    const finishes = calls.filter((c) => c.fn === 'staff_alert_finish');
    expect(finishes[0].args).toMatchObject({
      p_send_id: 's1',
      p_outcome: 'failed',
      p_error: 'build_failed',
    });
    expect(finishes[1].args).toMatchObject({
      p_send_id: 's2',
      p_outcome: 'sent',
    });
  });
});

describe('firstName', () => {
  it('takes the first word', () => {
    expect(firstName('  Sara  Ahmed ')).toBe('Sara');
    expect(firstName(null)).toBeNull();
  });
});
