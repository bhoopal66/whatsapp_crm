import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import {
  WA_DRAFT_MAX_CHARS,
  draftsMessage,
  makeBriefDrafts,
  pickForDrafts,
} from './agent-drafts';
import type { BriefChatItem, BriefItem } from './types';

const chat = (
  id: string,
  over: Partial<BriefChatItem> = {}
): BriefChatItem => ({
  kind: 'chat',
  id: `chat:${id}`,
  priority: 'high',
  reasons: ['unread'],
  score: 0,
  conversationId: id,
  contactId: `k-${id}`,
  name: `Name ${id}`,
  summary: null,
  next: null,
  waitingSince: null,
  unread: 1,
  voiceNotes: 0,
  mentionedBy: null,
  mentionedAt: null,
  mentionNoteId: null,
  quietDays: null,
  tag: null,
  why: ['assigned'],
  personal: false,
  optedOut: false,
  ...over,
});

describe('pickForDrafts', () => {
  it('takes urgent first, then high, then quiet, at most three', () => {
    const items: BriefItem[] = [
      chat('q', { priority: 'regular', reasons: ['quiet'] }),
      chat('h1'),
      chat('u', { priority: 'urgent', reasons: ['waiting_long'] }),
      chat('h2'),
      chat('p', { personal: true }),
      chat('o', { optedOut: true }),
      chat('m', { reasons: ['mention_unanswered'] }),
    ];
    expect(pickForDrafts(items).map((i) => i.conversationId)).toEqual([
      'u',
      'h1',
      'h2',
    ]);
  });
});

describe('draftsMessage', () => {
  it('numbers each draft and says nothing goes without an answer', () => {
    const text = draftsMessage([
      {
        n: 1,
        conversationId: 'a',
        contactId: 'k',
        name: 'Ali',
        text: 'Hi Ali',
      },
      { n: 2, conversationId: 'b', contactId: 'k2', name: null, text: 'Hi' },
    ]);
    expect(text).toContain('Reply with a number (1, 2) or ALL');
    expect(text).toContain('1. Ali\nHi Ali');
    expect(text).toContain('2. Customer\nHi');
    expect(draftsMessage([])).toBe('');
  });
});

describe('makeBriefDrafts', () => {
  interface Chat {
    department?: string | null;
    /** The number its last customer message came in on. */
    channel?: string | null;
    chatError?: boolean;
  }
  function db(
    chats: Record<string, Chat> = {},
    kept: {
      answered?: number;
      deleteError?: boolean;
      insertError?: boolean;
    } = {}
  ) {
    const inserted: unknown[] = [];
    /** What was done to morning_brief_drafts, in order. */
    const ops: string[] = [];
    const message = {
      id: 'm1',
      sender_type: 'customer',
      content_type: 'text',
      content_text: 'When will my card arrive?',
      media_url: null,
      created_at: '2026-12-18T04:00:00Z',
      status: 'received',
    };
    const from = (table: string) => {
      let chat: Chat = {};
      const q = {
        select: () => q,
        eq: (column: string, value: string) => {
          if (column === 'id' || column === 'conversation_id')
            chat = chats[value] ?? {};
          return q;
        },
        neq: async () => ({ count: kept.answered ?? 0, error: null }),
        order: () => q,
        limit: () =>
          Object.assign(Promise.resolve({ data: [message], error: null }), {
            maybeSingle: async () => ({
              data: { channel_id: chat.channel ?? null },
              error: null,
            }),
          }),
        maybeSingle: async () => {
          if (table !== 'conversations') return { data: null, error: null };
          return chat.chatError
            ? { data: null, error: { code: '57014' } }
            : {
                data: { inbox_department: chat.department ?? null },
                error: null,
              };
        },
        delete: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                eq: async () => {
                  ops.push('delete');
                  return { error: kept.deleteError ? { code: '57014' } : null };
                },
              }),
            }),
          }),
        }),
        insert: async (rows: unknown[]) => {
          ops.push('insert');
          inserted.push(...rows);
          return { error: kept.insertError ? { code: '57014' } : null };
        },
      };
      return q;
    };
    const rpc = async (_fn: string, args: { p_channel: string }) =>
      args.p_channel === 'broken'
        ? { data: null, error: { code: '57014', message: 'timeout' } }
        : { data: args.p_channel === 'hr-line', error: null };
    return { admin: { from, rpc } as unknown as SupabaseClient, inserted, ops };
  }

  const makeOne = async (
    kept: Parameters<typeof db>[1],
    items: BriefItem[],
    loadConfig = async () =>
      ({ provider: 'openai', model: 'm', systemPrompt: null }) as never
  ) => {
    const { admin, ops } = db({}, kept);
    const generate = vi.fn(async () => ({ text: 'Hello.', usage: null }));
    const out = await makeBriefDrafts(
      admin,
      { accountId: 'acc', userId: 'u1', localDate: '2026-12-18', items },
      {
        loadConfig,
        generate: generate as never,
        logUsage: async () => {},
        voiceTexts: async () => new Map(),
      }
    );
    return { made: out.length, ops, written: generate.mock.calls.length };
  };

  it("clears an earlier try's drafts before anything else, also when it makes none", async () => {
    expect(await makeOne({}, [chat('a')])).toEqual({
      made: 1,
      ops: ['delete', 'insert'],
      written: 1,
    });
    expect(await makeOne({}, [])).toMatchObject({ made: 0, ops: ['delete'] });
    expect(
      await makeOne({}, [chat('a')], (async () => null) as never)
    ).toMatchObject({ made: 0, ops: ['delete'] });
  });

  it('makes none over drafts it cannot clear, or that were answered already', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await makeOne({ deleteError: true }, [chat('a')])).toEqual({
      made: 0,
      ops: ['delete'],
      written: 0,
    });
    // Answered numbers stay theirs, and so do the ones beside them.
    expect(await makeOne({ answered: 1 }, [chat('a')])).toEqual({
      made: 0,
      ops: [],
      written: 0,
    });
    errors.mockRestore();
  });

  it('takes back what an unclear insert may have kept', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await makeOne({ insertError: true }, [chat('a')])).toMatchObject({
      made: 0,
      ops: ['delete', 'insert', 'delete'],
    });
    errors.mockRestore();
  });

  it('writes none for a chat that is not a sales chat, or cannot be checked', async () => {
    const generate = vi.fn(async () => ({ text: 'Hello.', usage: null }));
    const make = async (chats: Record<string, Chat>) => {
      const { admin } = db(chats);
      const out = await makeBriefDrafts(
        admin,
        {
          accountId: 'acc',
          userId: 'u1',
          localDate: '2026-12-18',
          items: Object.keys(chats).map((id) => chat(id)),
        },
        {
          loadConfig: async () =>
            ({ provider: 'openai', model: 'm', systemPrompt: null }) as never,
          generate: generate as never,
          logUsage: async () => {},
          voiceTexts: async () => new Map(),
        }
      );
      return out.map((d) => [d.n, d.conversationId]);
    };
    expect(
      await make({
        hr: { department: 'hr' },
        line: { channel: 'hr-line' },
        sales: { department: 'sales', channel: 'office' },
      })
    ).toEqual([[1, 'sales']]);
    expect(
      await make({ a: { chatError: true }, b: { channel: 'broken' } })
    ).toEqual([]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('keeps the drafts it could write, numbered, and leaves out a long one', async () => {
    const { admin, inserted } = db();
    const generate = vi
      .fn()
      .mockResolvedValueOnce({ text: ' It arrives tomorrow. ', usage: null })
      .mockResolvedValueOnce({
        text: 'x'.repeat(WA_DRAFT_MAX_CHARS + 1),
        usage: null,
      });
    const out = await makeBriefDrafts(
      admin,
      {
        accountId: 'acc',
        userId: 'u1',
        localDate: '2026-12-18',
        items: [chat('a'), chat('b')],
      },
      {
        loadConfig: async () =>
          ({ provider: 'openai', model: 'm', systemPrompt: null }) as never,
        generate: generate as never,
        logUsage: async () => {},
        voiceTexts: async () => new Map(),
      }
    );
    expect(out).toEqual([
      {
        n: 1,
        conversationId: 'a',
        contactId: 'k-a',
        name: 'Name a',
        text: 'It arrives tomorrow.',
      },
    ]);
    expect(inserted).toEqual([
      expect.objectContaining({
        n: 1,
        conversation_id: 'a',
        text: 'It arrives tomorrow.',
      }),
    ]);
    expect(generate.mock.calls[0][0].purpose).toBe('morning_brief');
  });

  it('writes nothing without AI set up', async () => {
    const { admin, inserted } = db();
    const out = await makeBriefDrafts(
      admin,
      {
        accountId: 'acc',
        userId: 'u1',
        localDate: '2026-12-18',
        items: [chat('a')],
      },
      { loadConfig: async () => null }
    );
    expect(out).toEqual([]);
    expect(inserted).toEqual([]);
  });
});
