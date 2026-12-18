import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import {
  TRANSCRIBE_MAX_BYTES,
  type TranscribeConfig,
} from '@/lib/pbx/transcribe';

const fetchOwnObject = vi.hoisted(() => vi.fn());
vi.mock('@/lib/media/own-object-server', () => ({ fetchOwnObject }));

import {
  inHouseConfig,
  readOwnAudio,
  voiceNoteTexts,
  withVoiceText,
  type VoiceDeps,
  type VoiceRow,
} from './voice-notes';

const cfg: TranscribeConfig = {
  baseUrl: 'http://speech:8000',
  model: 'whisper-1',
  apiKey: null,
  destination: 'own',
};

const row = (id: string, over: Partial<VoiceRow> = {}): VoiceRow => ({
  id,
  sender_type: 'customer',
  content_type: 'audio',
  content_text: null,
  media_url: `https://x/storage/v1/object/public/chat-media/account-a/${id}.ogg`,
  created_at: `2026-12-18T0${id.length}:00:00Z`,
  status: 'delivered',
  ...over,
});

function db(kept: Record<string, unknown>[] = []) {
  const upserts: Record<string, unknown>[] = [];
  const admin = {
    from: vi.fn(() => ({
      select: () => ({
        in: async () => ({ data: kept, error: null }),
      }),
      upsert: async (r: Record<string, unknown>) => {
        upserts.push(r);
        return { error: null };
      },
    })),
  } as unknown as SupabaseClient;
  return { admin, upserts };
}

const deps = (over: Partial<VoiceDeps> = {}): VoiceDeps => ({
  config: () => cfg,
  fetchAudio: async () => new Uint8Array([1, 2, 3]),
  transcribe: vi.fn(async () => ({
    ok: true as const,
    text: 'I want the loan',
    language: 'en',
  })),
  ...over,
});

const input = (rows: VoiceRow[], maxNew?: number) => ({
  accountId: 'a',
  conversationId: 'c',
  rows,
  maxNew,
});

describe('withVoiceText', () => {
  it('puts the words on customer voice notes only', () => {
    const out = withVoiceText(
      [row('v1'), row('t1', { content_type: 'text', content_text: 'hi' })],
      new Map([
        ['v1', 'hello'],
        ['t1', 'ignored'],
      ])
    );
    expect(out[0].content_text).toBe('said: "hello"');
    expect(out[1].content_text).toBe('hi');
  });
});

describe('voiceNoteTexts', () => {
  it('reuses a kept transcript and transcribes a new one', async () => {
    const { admin, upserts } = db([
      { message_id: 'v1', status: 'done', text: 'kept words', attempts: 1 },
    ]);
    const d = deps();
    const out = await voiceNoteTexts(admin, input([row('v1'), row('v22')]), d);
    expect(out.get('v1')).toBe('kept words');
    expect(out.get('v22')).toBe('I want the loan');
    expect(d.transcribe).toHaveBeenCalledOnce();
    expect(upserts[0]).toMatchObject({
      message_id: 'v22',
      account_id: 'a',
      conversation_id: 'c',
      status: 'done',
      text: 'I want the loan',
      attempts: 1,
    });
  });

  it('does nothing new without an in-house speech service', async () => {
    const { admin, upserts } = db();
    const d = deps({ config: () => null });
    const out = await voiceNoteTexts(admin, input([row('v1')]), d);
    expect(out.size).toBe(0);
    expect(d.transcribe).not.toHaveBeenCalled();
    expect(upserts).toHaveLength(0);
  });

  it('stops trying after three failures and keeps to maxNew', async () => {
    const { admin } = db([
      { message_id: 'v1', status: 'failed', text: null, attempts: 3 },
    ]);
    const d = deps();
    await voiceNoteTexts(
      admin,
      input([row('v1'), row('v22'), row('v333')], 1),
      d
    );
    expect(d.transcribe).toHaveBeenCalledOnce();
  });

  it('never reads audio that is not in our own bucket', async () => {
    const { admin, upserts } = db();
    const d = deps({ fetchAudio: async () => null });
    const out = await voiceNoteTexts(admin, input([row('v1')]), d);
    expect(out.size).toBe(0);
    expect(d.transcribe).not.toHaveBeenCalled();
    expect(upserts[0]).toMatchObject({ status: 'failed', error: 'no_audio' });
  });

  it('leaves out staff voice notes', async () => {
    const { admin } = db();
    const d = deps();
    await voiceNoteTexts(
      admin,
      input([row('v1', { sender_type: 'agent' })]),
      d
    );
    expect(d.transcribe).not.toHaveBeenCalled();
  });
});

describe('readOwnAudio', () => {
  const ACC = '11111111-2222-4333-8444-555555555555';
  const URL_A = `https://x/storage/v1/object/public/chat-media/account-${ACC}/v1.ogg`;
  const CHUNK = 1024 * 1024;

  /** A body without content-length, pulled one chunk at a time. */
  function streamed(chunks: number) {
    const pulled = { n: 0 };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (pulled.n >= chunks) return c.close();
          pulled.n += 1;
          c.enqueue(new Uint8Array(CHUNK));
        },
      },
      { highWaterMark: 0 }
    );
    return { res: new Response(body), pulled };
  }

  it('stops reading once a body without a length passes the limit', async () => {
    const limitChunks = Math.ceil(TRANSCRIBE_MAX_BYTES / CHUNK);
    const { res, pulled } = streamed(limitChunks + 40);
    expect(res.headers.get('content-length')).toBeNull();
    fetchOwnObject.mockResolvedValueOnce(res);
    expect(await readOwnAudio(URL_A, ACC)).toBeNull();
    expect(fetchOwnObject).toHaveBeenCalledOnce();
    expect(pulled.n).toBeGreaterThan(0);
    expect(pulled.n).toBeLessThanOrEqual(limitChunks + 2);
  });

  it('reads a body within the limit whole', async () => {
    const { res } = streamed(2);
    fetchOwnObject.mockResolvedValueOnce(res);
    const bytes = await readOwnAudio(URL_A, ACC);
    expect(bytes?.byteLength).toBe(2 * CHUNK);
  });
});

describe('inHouseConfig', () => {
  it('takes only a service on our own network', () => {
    expect(
      inHouseConfig({ CALL_TRANSCRIBE_URL: 'http://speech:8000' })
    ).not.toBeNull();
    expect(
      inHouseConfig({ CALL_TRANSCRIBE_URL: 'https://api.openai.com' })
    ).toBeNull();
    expect(inHouseConfig({})).toBeNull();
  });
});
