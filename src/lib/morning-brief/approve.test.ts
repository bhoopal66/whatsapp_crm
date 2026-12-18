import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type { NormalizedInboundMessage } from '@/lib/whatsapp/inbound';
import { CompanyChatRefusal } from '@/lib/whatsapp/company-chat-send';

import { approvalReply, handleBriefAnswers, parseApproval } from './approve';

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

const msg = (text: string): NormalizedInboundMessage =>
  ({
    id: 'm1',
    from: '971500000001',
    text,
  }) as NormalizedInboundMessage;

function admin(member: unknown, drafts: unknown[]) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const db = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'morning_brief_member_by_phone')
        return { data: member, error: null };
      if (fn === 'morning_brief_draft_claim')
        return { data: { off: false, drafts }, error: null };
      return { data: true, error: null };
    }),
  } as unknown as SupabaseClient;
  return { db, calls };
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
    const n = await handleBriefAnswers(db, 'acc', [msg('1 2')], {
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

  it('does nothing for a number that is nobody of the workspace', async () => {
    const { db, calls } = admin(null, [sending]);
    const reply = vi.fn(async () => {});
    expect(await handleBriefAnswers(db, 'acc', [msg('1')], { reply })).toBe(0);
    expect(calls.map((c) => c.fn)).toEqual(['morning_brief_member_by_phone']);
    expect(reply).not.toHaveBeenCalled();
  });
});
