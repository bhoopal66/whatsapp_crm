import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type { NormalizedInboundMessage } from '@/lib/whatsapp/inbound';
import { CompanyChatRefusal } from '@/lib/whatsapp/company-chat-send';

import {
  LATE_ANSWER,
  NOT_TODAYS_BRIEF,
  approvalReply,
  handleBriefAnswers,
  parseApproval,
} from './approve';

describe('parseApproval', () => {
  it('reads numbers and all', () => {
    expect(parseApproval('1')).toEqual({ all: false, ns: [1] });
    expect(parseApproval(' 3, 1 and 3 ')).toEqual({ all: false, ns: [1, 3] });
    expect(parseApproval('ALL')).toEqual({ all: true });
    expect(parseApproval('send all')).toEqual({ all: true });
  });

  it('is no answer for anything else', () => {
    for (const t of ['hello', '10', '1 please', 'thanks', '', null, '0'])
      expect(parseApproval(t)).toBeNull();
  });
});

describe('approvalReply', () => {
  it('says what went and why the rest did not', () => {
    expect(
      approvalReply([
        { n: 1, ok: true, reason: null },
        { n: 2, ok: false, reason: 'customer_wrote_again' },
      ])
    ).toBe(
      'Sent draft 1.\nNot sent 2: the customer wrote again, open the chat.'
    );
    expect(approvalReply([])).toMatch(/No drafts/);
  });
});

let nextId = 0;
const msg = (
  text: string,
  over: Partial<NormalizedInboundMessage> = {}
): NormalizedInboundMessage =>
  ({
    id: `q${(nextId += 1)}`,
    from: '971500000001',
    timestamp: String(Date.parse('2026-12-18T05:59:00Z') / 1000),
    contextMessageId: null,
    text,
    ...over,
  }) as NormalizedInboundMessage;

interface Setup {
  late?: boolean;
  /** Today's brief in the send log; an error when it cannot be read. */
  briefId?: string | null;
  sendsError?: boolean;
  approveOn?: boolean;
}

function admin(member: unknown, drafts: unknown[], setup: Setup = {}) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const filters: Record<string, unknown> = {};
  const q = {
    select: () => q,
    eq: (column: string, value: unknown) => {
      filters[column] = value;
      return q;
    },
    maybeSingle: async () =>
      setup.sendsError
        ? { data: null, error: { code: '57014' } }
        : { data: { provider_message_id: setup.briefId ?? null }, error: null },
  };
  const db = {
    from: () => q,
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'morning_brief_member_by_phone')
        return { data: member, error: null };
      if (fn === 'morning_brief_draft_claim')
        return {
          data: { off: false, late: setup.late ?? false, drafts },
          error: null,
        };
      if (fn === 'morning_brief_agent_switches')
        return {
          data: { reply_approve: setup.approveOn ?? true },
          error: null,
        };
      return { data: true, error: null };
    }),
  } as unknown as SupabaseClient;
  return { db, calls, filters };
}

const sending = {
  id: 'd1',
  n: 1,
  conversation_id: 'c1',
  contact_id: 'k1',
  text: 'Hello, your documents are ready.',
  claimed_at: '2026-12-18T06:00:00Z',
  status: 'sending',
  reason: null,
};
const skipped = {
  id: 'd2',
  n: 2,
  conversation_id: 'c2',
  contact_id: 'k2',
  text: null,
  claimed_at: null,
  status: 'skipped',
  reason: 'already_answered',
};

describe('handleBriefAnswers', () => {
  it('sends the drafts named, finishes them and answers the person', async () => {
    const { db, calls } = admin({ user_id: 'u1' }, [sending, skipped]);
    const sendToChat = vi.fn(async () => ({
      outcome: 'sent' as const,
      via: 'text' as const,
      providerMessageId: 'p1',
      messageId: 'm9',
    }));
    const reply = vi.fn(async () => {});
    const n = await handleBriefAnswers(db, 'acc', [msg('1 2', { id: 'm1' })], {
      sendToChat,
      reply,
      now: () => new Date('2026-12-18T06:00:00Z'),
    });
    expect(n).toBe(1);
    expect(
      calls.find((c) => c.fn === 'morning_brief_draft_claim')?.args
    ).toEqual({
      p_account: 'acc',
      p_user: 'u1',
      p_ns: [1, 2],
      p_answered_at: '2026-12-18T05:59:00.000Z',
      p_now: '2026-12-18T06:00:00.000Z',
    });
    expect(sendToChat).toHaveBeenCalledTimes(1);
    expect(
      (sendToChat.mock.calls[0] as unknown as [unknown, unknown])[1]
    ).toMatchObject({
      conversationId: 'c1',
      contactId: 'k1',
      text: sending.text,
    });
    expect(
      calls.find((c) => c.fn === 'morning_brief_draft_finish')?.args
    ).toMatchObject({ p_id: 'd1', p_outcome: 'sent' });
    expect(reply).toHaveBeenCalledWith(
      db,
      'acc',
      '971500000001',
      'Sent draft 1.\nNot sent 2: already answered.',
      'morning_brief_answer:m1'
    );
  });

  it('marks a refused send failed', async () => {
    const { db, calls } = admin({ user_id: 'u1' }, [sending]);
    await handleBriefAnswers(db, 'acc', [msg('all')], {
      sendToChat: async () => {
        throw new CompanyChatRefusal('opted_out');
      },
      reply: async () => {},
    });
    expect(
      calls.find((c) => c.fn === 'morning_brief_draft_finish')?.args
    ).toMatchObject({ p_outcome: 'failed', p_reason: 'opted_out' });
    expect(
      calls.find((c) => c.fn === 'morning_brief_draft_claim')?.args.p_ns
    ).toBeNull();
  });

  const run = async (
    db: SupabaseClient,
    m: NormalizedInboundMessage
  ): Promise<{ sends: number; replies: string[] }> => {
    const replies: string[] = [];
    let sends = 0;
    await handleBriefAnswers(db, 'acc', [m], {
      sendToChat: async () => {
        sends += 1;
        return {
          outcome: 'sent' as const,
          via: 'text' as const,
          providerMessageId: 'p',
          messageId: 'm',
        };
      },
      reply: async (_db, _account, _phone, text) => {
        replies.push(text);
      },
      now: () => new Date('2026-12-18T21:00:00Z'),
    });
    return { sends, replies };
  };
  const member = { user_id: 'u1', time_zone: 'Asia/Dubai' };
  const claimed = (calls: { fn: string }[]) =>
    calls.some((c) => c.fn === 'morning_brief_draft_claim');

  it('sends nothing for a message without a readable time', async () => {
    for (const timestamp of ['', 'soon', '0']) {
      const { db, calls } = admin(member, [sending]);
      const out = await run(db, msg('1', { timestamp }));
      expect(out).toEqual({ sends: 0, replies: [NOT_TODAYS_BRIEF] });
      expect(claimed(calls)).toBe(false);
    }
  });

  it('tells the person that a late answer sent nothing', async () => {
    const { db } = admin(member, [], { late: true });
    expect(await run(db, msg('1'))).toEqual({
      sends: 0,
      replies: [LATE_ANSWER],
    });
  });

  it("takes an answer that quotes today's brief, whatever the id's prefix", async () => {
    for (const briefId of [
      'true_971@c.us_3EB0A',
      '3EB0A',
      'true_9@lid_3EB0A',
    ]) {
      const { db, filters } = admin(member, [sending], { briefId });
      const out = await run(
        db,
        msg('1', { contextMessageId: 'true_971@c.us_3EB0A' })
      );
      expect(out.sends).toBe(1);
      // The workspace's day: 21:00 UTC is already the 19th in Dubai.
      expect(filters).toMatchObject({
        account_id: 'acc',
        automation: 'morning_brief',
        user_id: 'u1',
        local_date: '2026-12-19',
      });
    }
  });

  it('sends nothing when the quoted message is another one, or cannot be checked', async () => {
    const setups: Setup[] = [
      { briefId: 'true_971@c.us_3EB0B' },
      { briefId: null },
      { briefId: 'true_971@c.us_3EB0A', sendsError: true },
    ];
    for (const setup of setups) {
      const { db, calls } = admin(member, [sending], setup);
      const out = await run(
        db,
        msg('1', { contextMessageId: 'true_971@c.us_3EB0A' })
      );
      expect(out).toEqual({ sends: 0, replies: [NOT_TODAYS_BRIEF] });
      expect(claimed(calls)).toBe(false);
    }
  });

  it('stays silent about a quote where nobody approves drafts', async () => {
    const { db } = admin(member, [sending], { approveOn: false });
    const out = await run(db, msg('1', { contextMessageId: 'x_1' }));
    expect(out).toEqual({ sends: 0, replies: [] });
  });

  it('answers a webhook delivered twice only once', async () => {
    const m = msg('1');
    const first = await run(admin(member, [sending]).db, m);
    expect(first.replies).toEqual(['Sent draft 1.']);
    const second = await run(admin(member, []).db, m);
    expect(second).toEqual({ sends: 0, replies: [] });
    // Another message naming a settled draft is still answered.
    const third = await run(admin(member, []).db, msg('1'));
    expect(third.replies).toEqual([
      'No drafts are waiting for that answer today.',
    ]);
  });

  it('says why a chat the person can no longer open got nothing', async () => {
    const { db } = admin(member, [{ ...skipped, reason: 'no_access' }]);
    expect((await run(db, msg('2'))).replies).toEqual([
      'Not sent 2: you can no longer open that chat.',
    ]);
  });

  it('does nothing for a number that is nobody of the workspace', async () => {
    const { db, calls } = admin(null, [sending]);
    const reply = vi.fn(async () => {});
    expect(await handleBriefAnswers(db, 'acc', [msg('1')], { reply })).toBe(0);
    expect(calls.map((c) => c.fn)).toEqual(['morning_brief_member_by_phone']);
    expect(reply).not.toHaveBeenCalled();
  });
});
