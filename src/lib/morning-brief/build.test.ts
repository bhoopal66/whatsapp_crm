import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { buildBrief, type BuildBriefDeps } from './build';
import type { BriefChatFacts } from './types';

const NOW = new Date('2026-12-18T05:00:00Z');

const chat: BriefChatFacts = {
  conversation_id: 'conv-1',
  contact_id: 'c-1',
  contact_name: 'Sara',
  assigned: true,
  owner: false,
  personal: false,
  opted_out: false,
  status: 'open',
  unread: 1,
  waiting_since: '2026-12-18T04:00:00Z',
  last_message_at: '2026-12-18T04:00:00Z',
  tag: null,
  customer_messages: 1,
  voice_notes: 1,
  last_staff_at: null,
  mentioned_at: null,
  mentioned_by: null,
  answered_mention: false,
  mention_note_id: null,
};

const voiceRow = {
  id: 'm-voice',
  sender_type: 'customer',
  content_type: 'audio',
  content_text: null,
  media_url: 'https://x/storage/v1/object/public/chat-media/acc/v.ogg',
  created_at: '2026-12-18T04:00:00Z',
  status: 'delivered',
};

/** Every query chain answers its table's rows; the chats come by RPC. */
function fakeAdmin(): SupabaseClient {
  const chain = (table: string): unknown => {
    const result = {
      data: table === 'messages' ? [voiceRow] : [],
      error: null,
    };
    const self: unknown = new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === 'then'
            ? (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) =>
                Promise.resolve(result).then(ok, no)
            : () => self,
      }
    );
    return self;
  };
  return {
    from: vi.fn(chain),
    rpc: vi.fn(async () => ({ data: [chat], error: null })),
  } as unknown as SupabaseClient;
}

function deps(on: boolean) {
  return {
    loadConfig: vi.fn(async () => ({ provider: 'openai', model: 'm' })),
    generate: vi.fn(async () => ({ text: '', usage: null })),
    logUsage: vi.fn(async () => undefined),
    voiceTexts: vi.fn(async () => new Map([['m-voice', 'I want the loan']])),
    enabled: vi.fn(async () => on),
  } as unknown as BuildBriefDeps & {
    voiceTexts: ReturnType<typeof vi.fn>;
    enabled: ReturnType<typeof vi.fn>;
    generate: ReturnType<typeof vi.fn>;
  };
}

const args = {
  accountId: 'acc',
  userId: 'u1',
  localDate: '2026-12-18',
  zone: 'Asia/Dubai',
  now: NOW,
};

describe('buildBrief and customer voice notes (453)', () => {
  it('reads no voice note while the brief is off in the workspace', async () => {
    const d = deps(false);
    const admin = fakeAdmin();
    await buildBrief(admin, args, d);
    expect(d.enabled).toHaveBeenCalledWith(admin, 'acc');
    expect(d.voiceTexts).not.toHaveBeenCalled();
    expect(d.generate).toHaveBeenCalledOnce();
    const prompt = JSON.stringify(d.generate.mock.calls[0][0]);
    expect(prompt).not.toContain('I want the loan');
  });

  it('reads them while it is on', async () => {
    const d = deps(true);
    await buildBrief(fakeAdmin(), args, d);
    expect(d.voiceTexts).toHaveBeenCalledOnce();
    expect(JSON.stringify(d.generate.mock.calls[0][0])).toContain(
      'I want the loan'
    );
  });
});
