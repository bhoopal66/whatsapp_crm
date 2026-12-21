import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

import type { EveningClaim } from './evening';
import { leaderMessage, type LeaderClaim } from './leader';
import { runMorningBriefs, type MorningBriefClaim } from './run';
import { firstName } from './send-log';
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

function admin(
  claims: (MorningBriefClaim | null)[],
  leaderClaims: (LeaderClaim | null)[] = [],
  eveningClaims: (EveningClaim | null)[] = []
) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const queue = [...claims];
  const leaders = [...leaderClaims];
  const evenings = [...eveningClaims];
  /** The filters of each delete. */
  const deleted: Record<string, unknown>[] = [];
  const failDelete = { on: false };
  const db = {
    from: (table: string) => ({
      delete: () => {
        const filters: Record<string, unknown> = { table };
        const q = {
          eq: (column: string, value: unknown) => {
            filters[column] = value;
            return q;
          },
          then: (done: (r: unknown) => void) => {
            deleted.push(filters);
            done({ error: failDelete.on ? { code: '57014' } : null });
          },
        };
        return q;
      },
    }),
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'morning_brief_claim')
        return { data: queue.shift() ?? null, error: null };
      if (fn === 'morning_brief_mention_bells') return { data: 0, error: null };
      if (fn === 'morning_brief_meeting_bells') return { data: 0, error: null };
      if (fn === 'morning_brief_hand_over') return { data: 0, error: null };
      if (fn === 'morning_brief_move_reminders')
        return { data: 2, error: null };
      if (fn === 'morning_brief_leader_claim')
        return { data: leaders.shift() ?? null, error: null };
      if (fn === 'morning_brief_evening_claim')
        return { data: evenings.shift() ?? null, error: null };
      return { data: 'sent', error: null };
    }),
  } as unknown as SupabaseClient;
  return { db, calls, deleted, failDelete };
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
  switches: async () => ({
    reply_approve: false,
    internal_work: false,
    holding_reply: false,
  }),
  holding: async () => ({ sent: 0, failed: 0 }),
};

describe('runMorningBriefs, acting by itself (458)', () => {
  const on = async () => ({
    reply_approve: true,
    internal_work: true,
    holding_reply: true,
  });

  it('moves late reminders, then sends the brief with its numbered drafts', async () => {
    const { db, calls } = admin([claim(), null]);
    const drafts = vi.fn(async () => [
      {
        n: 1,
        conversationId: 'cv1',
        contactId: 'ct1',
        name: 'Omar',
        text: 'Hello Omar, your file went to the bank today.',
      },
    ]);
    const send = vi.fn(async () => ({
      outcome: 'sent' as const,
      text: 'x',
      messageId: 'm1',
    }));
    const out = await runMorningBriefs(db, {
      ...base,
      loadAutomation: async () => ({ channel, fallback: true }),
      switches: on,
      drafts,
      holding: async () => ({ sent: 3, failed: 1 }),
      build: async () => brief,
      store: async () => 'b1',
      send,
    });
    expect(
      calls.find((c) => c.fn === 'morning_brief_move_reminders')?.args
    ).toEqual({
      p_account: 'acc',
      p_user: 'u1',
      p_now: '2026-12-18T05:01:00.000Z',
    });
    expect(drafts).toHaveBeenCalledOnce();
    const req = (send.mock.calls[0] as unknown as [{ messageText: string }])[0];
    expect(req.messageText).toContain(
      'I moved 2 reminders that were 2 days or more late to today.'
    );
    expect(req.messageText).toContain('*DRAFTS READY*');
    expect(req.messageText).toContain(
      '1. Omar\nHello Omar, your file went to the bank today.'
    );
    expect(calls.some((c) => c.fn === 'morning_brief_hand_over')).toBe(true);
    expect(out).toMatchObject({
      remindersMoved: 2,
      chatsHanded: 0,
      holdingSent: 3,
      holdingFailed: 1,
    });
  });

  const own = { ...channel, id: 'auto', label: 'Automatic' } as WhatsAppChannel;
  const draft = {
    n: 1,
    conversationId: 'cv1',
    contactId: 'ct1',
    name: 'Omar',
    text: 'Hello Omar.',
  };
  type Sent = {
    channel: { id: string };
    messageText: string;
    idempotencyKey: string;
  };
  /** One brief with a draft; `answer` is what the own number's send says. */
  const sendWithDraft = async (
    answer: { outcome: 'failed' | 'skipped' | 'retry'; error: string } | null,
    opts: { fallback?: boolean; deleteFails?: boolean } = {}
  ) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, calls, deleted, failDelete } = admin([claim(), null]);
    failDelete.on = opts.deleteFails ?? false;
    const sent: Sent[] = [];
    const deletedBefore: number[] = [];
    await runMorningBriefs(db, {
      ...base,
      loadAutomation: async () => ({
        channel: own,
        fallback: opts.fallback ?? true,
      }),
      switches: on,
      drafts: async () => [draft],
      build: async () => brief,
      store: async () => 'b1',
      send: async (req) => {
        sent.push(req as unknown as Sent);
        deletedBefore.push(deleted.length);
        return answer && req.channel?.id === 'auto'
          ? { ...answer, text: null }
          : { outcome: 'sent' as const, text: 'x', messageId: 'm1' };
      },
    });
    errors.mockRestore();
    return {
      sent,
      deleted,
      deletedBefore,
      finish: calls.find((c) => c.fn === 'staff_alert_finish')?.args,
    };
  };

  it('sends the drafts only from the number that reads the answers', async () => {
    const went = await sendWithDraft(null);
    expect(went.sent.map((s) => s.channel.id)).toEqual(['auto']);
    expect(went.deleted).toEqual([]);

    const down = await sendWithDraft({
      outcome: 'failed',
      error: 'number_disconnected',
    });
    expect(down.sent.map((s) => s.channel.id)).toEqual(['auto', 'ch1']);
    expect(down.sent[0].messageText).toContain('*DRAFTS READY*');
    expect(down.sent[1].messageText).not.toContain('DRAFTS');
    expect(down.sent[1].messageText).not.toContain('Hello Omar');
    expect(down.sent[1].idempotencyKey).toBe(
      `${down.sent[0].idempotencyKey}:other:ch1`
    );
    // The drafts are gone before the other number is asked.
    expect(down.deletedBefore).toEqual([0, 1]);
    expect(down.deleted).toEqual([
      {
        table: 'morning_brief_drafts',
        account_id: 'acc',
        user_id: 'u1',
        local_date: '2026-12-18',
        status: 'ready',
      },
    ]);
    expect(down.finish?.p_outcome).toBe('sent');
  });

  it('keeps the drafts of a brief that may have gone out', async () => {
    for (const answer of [
      { outcome: 'failed' as const, error: 'uncertain: timeout' },
      { outcome: 'retry' as const, error: 'gateway_unavailable' },
    ]) {
      const out = await sendWithDraft(answer);
      expect(out.sent).toHaveLength(1);
      expect(out.deleted).toEqual([]);
    }
  });

  it('deletes the drafts of a brief nobody received, and asks no other number when it may not', async () => {
    const noFallback = await sendWithDraft(
      { outcome: 'failed', error: 'gateway_refused' },
      { fallback: false }
    );
    expect(noFallback.sent).toHaveLength(1);
    expect(noFallback.deleted).toHaveLength(1);
    const other = await sendWithDraft({
      outcome: 'failed',
      error: 'channel_unusable',
    });
    expect(other.sent).toHaveLength(1);
    expect(other.deleted).toHaveLength(1);
    // Still there: a "1" on a brief without them would send one unread.
    const stuck = await sendWithDraft(
      { outcome: 'failed', error: 'number_disconnected' },
      { deleteFails: true }
    );
    expect(stuck.sent).toHaveLength(1);
    expect(stuck.finish?.p_error).toBe('number_disconnected');
  });

  it('leaves no draft behind when the drafts step or the build fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = {
      ...base,
      loadAutomation: async () => ({ channel: own, fallback: true }),
      switches: on,
      store: async () => 'b1',
      send: async () => ({
        outcome: 'sent' as const,
        text: 'x',
        messageId: 'm1',
      }),
    };
    const step = admin([claim(), null]);
    await runMorningBriefs(step.db, {
      ...deps,
      build: async () => brief,
      drafts: async () => {
        throw new Error('timeout');
      },
    });
    expect(step.deleted).toHaveLength(1);
    const build = admin([claim(), null]);
    await runMorningBriefs(build.db, {
      ...deps,
      build: async () => {
        throw new Error('boom');
      },
    });
    expect(build.deleted).toHaveLength(1);
    errors.mockRestore();
  });

  it('numbers nothing but drafts for somebody who approves them, and numbers as before for the rest', async () => {
    const waiting = {
      ...brief,
      items: [
        {
          kind: 'chat',
          id: 'chat:cv1',
          priority: 'urgent',
          reasons: ['waiting_long'],
          score: 1,
          conversationId: 'cv1',
          contactId: 'ct1',
          name: 'Omar',
          summary: null,
          next: null,
          waitingSince: '2026-12-17T05:00:00Z',
          unread: 1,
          voiceNotes: 0,
          quietDays: null,
          why: ['assigned'],
          personal: false,
          optedOut: false,
        },
      ],
    } as unknown as typeof brief;
    const texts: string[] = [];
    const keys: string[] = [];
    for (const switches of [on, base.switches]) {
      const { db } = admin([claim(), null]);
      await runMorningBriefs(db, {
        ...base,
        switches,
        loadAutomation: async () => ({ channel: own, fallback: true }),
        drafts: async () => [],
        build: async () => waiting,
        store: async () => 'b1',
        send: async (req) => {
          texts.push((req as unknown as Sent).messageText);
          keys.push((req as unknown as Sent).idempotencyKey);
          return { outcome: 'sent' as const, text: 'x', messageId: 'm1' };
        },
      });
    }
    expect(texts[0]).toMatch(/^• Omar/m);
    expect(texts[0]).not.toMatch(/^1\. /m);
    expect(texts[1]).toMatch(/^1\. Omar/m);
    // The key the gateway recognises a repeat by.
    const at = Date.parse('2026-12-18T05:01:00Z');
    expect(keys).toEqual([`morning_brief:s1:${at}`, `morning_brief:s1:${at}`]);
  });

  it('makes no drafts where answers cannot be read (no number for automatic messages)', async () => {
    const { db } = admin([claim(), null]);
    const drafts = vi.fn(async () => []);
    const send = vi.fn(async () => ({
      outcome: 'sent' as const,
      text: 'x',
      messageId: 'm1',
    }));
    await runMorningBriefs(db, {
      ...base,
      switches: on,
      drafts,
      build: async () => brief,
      store: async () => 'b1',
      send,
    });
    expect(drafts).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it('makes no drafts for somebody without a number', async () => {
    const { db } = admin([claim({ phone: null }), null]);
    const drafts = vi.fn(async () => []);
    await runMorningBriefs(db, {
      ...base,
      switches: on,
      drafts,
      build: async () => brief,
      store: async () => 'b1',
      send: vi.fn(),
    });
    expect(drafts).not.toHaveBeenCalled();
  });

  it('moves nothing and drafts nothing while the switches are off', async () => {
    const { db, calls } = admin([claim(), null]);
    const drafts = vi.fn(async () => []);
    await runMorningBriefs(db, {
      ...base,
      drafts,
      build: async () => brief,
      store: async () => 'b1',
      send: async () => ({
        outcome: 'sent' as const,
        text: 'x',
        messageId: 'm',
      }),
    });
    expect(calls.some((c) => c.fn === 'morning_brief_move_reminders')).toBe(
      false
    );
    expect(drafts).not.toHaveBeenCalled();
  });
});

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
    expect(out).toEqual({
      built: 1,
      sent: 1,
      failed: 0,
      leadersSent: 0,
      leadersFailed: 0,
      eveningSent: 0,
      eveningFailed: 0,
      mentionBells: 0,
      meetingBells: 0,
      remindersMoved: 0,
      chatsHanded: 0,
      holdingSent: 0,
      holdingFailed: 0,
    });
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
    expect(out).toEqual({
      built: 1,
      sent: 0,
      failed: 0,
      leadersSent: 0,
      leadersFailed: 0,
      eveningSent: 0,
      eveningFailed: 0,
      mentionBells: 0,
      meetingBells: 0,
      remindersMoved: 0,
      chatsHanded: 0,
      holdingSent: 0,
      holdingFailed: 0,
    });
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
    expect(out).toEqual({
      built: 1,
      sent: 1,
      failed: 1,
      leadersSent: 0,
      leadersFailed: 0,
      eveningSent: 0,
      eveningFailed: 0,
      mentionBells: 0,
      meetingBells: 0,
      remindersMoved: 0,
      chatsHanded: 0,
      holdingSent: 0,
      holdingFailed: 0,
    });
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

describe('runMorningBriefs when a step fails', () => {
  it('still rings the bells and runs the leaders after a failed claim', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    const db = {
      rpc: vi.fn(async (fn: string) => {
        seen.push(fn);
        if (fn === 'morning_brief_claim')
          return { data: null, error: { message: 'timeout' } };
        if (fn === 'morning_brief_mention_bells')
          return { data: 2, error: null };
        if (fn === 'morning_brief_meeting_bells')
          return { data: 3, error: null };
        return { data: null, error: null };
      }),
    } as unknown as SupabaseClient;
    const build = vi.fn();
    const out = await runMorningBriefs(db, {
      ...base,
      build,
      store: async () => 'b1',
      send: vi.fn(),
    });
    expect(out).toMatchObject({ built: 0, mentionBells: 2, meetingBells: 3 });
    expect(build).not.toHaveBeenCalled();
    expect(seen.filter((f) => f === 'morning_brief_claim')).toHaveLength(1);
    expect(seen).toContain('morning_brief_leader_claim');
    expect(errors).toHaveBeenCalledWith(
      '[morning-brief] claim failed: timeout'
    );
    errors.mockRestore();
  });

  it('runs each later step even when one before it throws', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    const db = {
      rpc: vi.fn(async (fn: string) => {
        seen.push(fn);
        if (fn === 'morning_brief_mention_bells') throw new Error('reset');
        if (fn === 'morning_brief_meeting_bells')
          return { data: null, error: { message: 'denied' } };
        return { data: null, error: null };
      }),
    } as unknown as SupabaseClient;
    const out = await runMorningBriefs(db, {
      ...base,
      build: async () => brief,
      store: async () => 'b1',
      send: vi.fn(),
    });
    expect(out).toMatchObject({ mentionBells: 0, meetingBells: 0 });
    expect(seen).toContain('morning_brief_meeting_bells');
    expect(seen).toContain('morning_brief_leader_claim');
    expect(seen).toContain('morning_brief_evening_claim');
    expect(errors).toHaveBeenCalledWith(
      '[morning-brief] mention bells failed: reset'
    );
    expect(errors).toHaveBeenCalledWith(
      '[morning-brief] meeting bells failed: denied'
    );
    errors.mockRestore();
  });
});

describe("the team leader's noon alert", () => {
  const leader = (over: Partial<LeaderClaim> = {}): LeaderClaim => ({
    send_id: 'l1',
    account_id: 'acc',
    user_id: 'tl',
    full_name: 'Omar Khan',
    phone: '971501112222',
    local_date: '2026-12-18',
    time_zone: 'Asia/Dubai',
    chats: [
      {
        conversation_id: 'c1',
        contact_name: 'Fatima',
        agent_name: 'Sara',
        waiting_since: '2026-12-18T01:00:00Z',
      },
    ],
    tasks: [
      {
        task_id: 't1',
        title: 'Call back about the documents',
        contact_name: null,
        agent_name: 'Sara',
        due_at: '2026-12-13T05:00:00Z',
      },
    ],
    ...over,
  });

  it('sends the leader the waiting chats and logs only the count', async () => {
    const { db, calls } = admin([null], [leader(), null]);
    const send = vi.fn(async () => ({
      outcome: 'sent' as const,
      text: 'x',
      messageId: 'm1',
    }));
    const out = await runMorningBriefs(db, {
      ...base,
      build: async () => brief,
      store: async () => 'b1',
      send,
    });
    expect(out).toMatchObject({ built: 0, leadersSent: 1, leadersFailed: 0 });
    const req = (
      send.mock.calls[0] as unknown as [{ messageText: string; phone: string }]
    )[0];
    expect(req.phone).toBe('971501112222');
    expect(req.messageText).toContain('Hi Omar, your team needs a hand');
    expect(req.messageText).toContain('1 customer is still waiting');
    expect(req.messageText).toContain(
      '"Call back about the documents": Sara, 5 days overdue'
    );
    expect(req.messageText).toContain('Fatima: Sara, waiting 4 h');
    expect(req.messageText).toContain('https://crm.example.com/inbox?c=c1');
    const finish = calls.find((c) => c.fn === 'staff_alert_finish')!;
    expect(finish.args).toMatchObject({
      p_send_id: 'l1',
      p_outcome: 'sent',
      p_message_text: 'Team needs a hand: 1 waiting, 1 overdue (from Office)',
    });
  });

  it('sends nothing to a leader without a number', async () => {
    const { db } = admin([null], [leader({ phone: null }), null]);
    const send = vi.fn();
    const out = await runMorningBriefs(db, {
      ...base,
      build: async () => brief,
      store: async () => 'b1',
      send,
    });
    expect(out).toMatchObject({
      leadersSent: 0,
      leadersFailed: 0,
      eveningSent: 0,
      eveningFailed: 0,
      mentionBells: 0,
      meetingBells: 0,
      remindersMoved: 0,
      chatsHanded: 0,
      holdingSent: 0,
      holdingFailed: 0,
    });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('leaderMessage', () => {
  it('lists at most 15 chats and counts the rest', () => {
    const chats = Array.from({ length: 20 }, (_, i) => ({
      conversation_id: `c${i}`,
      contact_name: null,
      agent_name: 'Sara',
      waiting_since: '2026-12-17T20:00:00Z',
    }));
    const text = leaderMessage({
      firstName: null,
      chats,
      now: Date.parse('2026-12-18T08:00:00Z'),
      appUrl: '',
    });
    expect(text.startsWith('Hi, your team needs a hand')).toBe(true);
    expect(text).toContain('20 customers are still waiting');
    expect(text).not.toContain('reminder');
    expect(text.match(/^• /gm)).toHaveLength(15);
    expect(text).toContain('…and 5 more.');
    expect(text).toContain('A customer: Sara, waiting 12 h');
  });
});

describe('firstName', () => {
  it('takes the first word', () => {
    expect(firstName('  Sara  Ahmed ')).toBe('Sara');
    expect(firstName(null)).toBeNull();
  });
});

describe("the team leader's evening task list", () => {
  const evening: EveningClaim = {
    send_id: 'e1',
    account_id: 'acc',
    user_id: 'tl',
    full_name: 'Omar Khan',
    phone: '971501112222',
    local_date: '2026-12-19',
    time_zone: 'Asia/Dubai',
    tasks: [
      {
        task_id: 't1',
        agent_id: 'u1',
        agent_name: 'Sara',
        title: 'Send the salary letter',
        contact_name: 'Fatima',
        due_at: '2026-12-19T06:00:00Z',
        days_late: 0,
      },
    ],
    all_done: ['Yusuf'],
  };

  it('sends the list after the noon alert and logs only counts', async () => {
    const { db, calls } = admin([null], [null], [evening, null]);
    const send = vi.fn(async () => ({
      outcome: 'sent' as const,
      text: 'x',
      messageId: 'm1',
    }));
    const out = await runMorningBriefs(db, {
      ...base,
      build: async () => brief,
      store: async () => 'b1',
      send,
    });
    expect(out).toMatchObject({ eveningSent: 1, eveningFailed: 0 });
    const req = (
      send.mock.calls[0] as unknown as [
        { messageText: string; phone: string; idempotencyKey: string },
      ]
    )[0];
    expect(req.phone).toBe('971501112222');
    expect(req.messageText).toContain('*Sara*: 1 task');
    expect(req.messageText).toContain(
      '"Send the salary letter" (Fatima), due today'
    );
    expect(req.idempotencyKey).toMatch(/^morning_brief_evening:e1:/);
    const finish = calls.find((c) => c.fn === 'staff_alert_finish')!;
    expect(finish.args.p_send_id).toBe('e1');
    expect(finish.args.p_message_text).toBe(
      'Team tasks not done: 1 open with 1 person (from Office)'
    );
    expect(String(finish.args.p_message_text)).not.toContain('Fatima');
  });
});
