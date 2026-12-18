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
  function db() {
    const inserted: unknown[] = [];
    const q = {
      select: () => q,
      eq: () => q,
      neq: async () => ({ count: 0, error: null }),
      order: () => q,
      limit: async () => ({
        data: [
          {
            id: 'm1',
            sender_type: 'customer',
            content_type: 'text',
            content_text: 'When will my card arrive?',
            media_url: null,
            created_at: '2026-12-18T04:00:00Z',
            status: 'received',
          },
        ],
        error: null,
      }),
      delete: () => ({
        eq: () => ({
          eq: () => ({ eq: () => ({ eq: async () => ({ error: null }) }) }),
        }),
      }),
      insert: async (rows: unknown[]) => {
        inserted.push(...rows);
        return { error: null };
      },
    };
    return { admin: { from: () => q } as unknown as SupabaseClient, inserted };
  }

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
