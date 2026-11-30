// Call transcripts (357): the service config, the client, which
// recordings are due, and the cron step's rules: off until configured
// and switched on, the playback rule decides, one per run, a failure is
// a code (never the service's words), OpenAI passes the transfer rule.
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AiError } from '@/lib/ai/types';

import {
  TRANSCRIBE_MAX_ATTEMPTS,
  TRANSCRIBE_MAX_BYTES,
  dueCandidates,
  transcribeCostUsd,
  normaliseLanguage,
  readTranscribeConfig,
  tidyTranscript,
  transcribeAudio,
  transcribePendingRecordings,
} from './transcribe';

const ENV = {
  CALL_TRANSCRIBE_URL: 'http://whisper:8000/',
  CALL_TRANSCRIBE_MODEL: 'Systran/faster-whisper-large-v3',
};
const ACC = '22222222-2222-4222-8222-222222222222';
const CALL_A = '44444444-4444-4444-8444-444444444444';
const CALL_B = '55555555-5555-4555-8555-555555555555';
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

describe('readTranscribeConfig', () => {
  it('reads the service, defaulting the model', () => {
    expect(readTranscribeConfig(ENV)).toEqual({
      baseUrl: 'http://whisper:8000',
      model: 'Systran/faster-whisper-large-v3',
      apiKey: null,
      destination: 'own',
    });
    expect(
      readTranscribeConfig({
        CALL_TRANSCRIBE_URL: 'https://stt.example.com/api',
      })
    ).toMatchObject({
      baseUrl: 'https://stt.example.com/api',
      model: 'whisper-1',
    });
    expect(
      readTranscribeConfig({ CALL_TRANSCRIBE_URL: 'https://api.openai.com' })
        ?.destination
    ).toBe('openai');
  });

  it('refuses plain http to a public host, credentials in the URL, or nothing', () => {
    expect(readTranscribeConfig({})).toBeNull();
    expect(
      readTranscribeConfig({ CALL_TRANSCRIBE_URL: 'http://stt.example.com' })
    ).toBeNull();
    expect(
      readTranscribeConfig({
        CALL_TRANSCRIBE_URL: 'https://u:p@stt.example.com',
      })
    ).toBeNull();
    expect(
      readTranscribeConfig({ CALL_TRANSCRIBE_URL: 'http://192.168.1.20:9000' })
        ?.baseUrl
    ).toBe('http://192.168.1.20:9000');
  });
});

describe('transcribeAudio', () => {
  const cfg = readTranscribeConfig({ ...ENV, CALL_TRANSCRIBE_API_KEY: 'k' })!;
  const audio = new Uint8Array([1, 2, 3]);

  it('posts the audio and model, and reads text and language', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({
        text: '  Hello,\r\n\n\n\nhow   are you? ',
        language: 'english',
      })
    );
    const out = await transcribeAudio(cfg, audio, 'a.mp3', {
      timeoutMs: 5000,
      fetcher: fetcher as typeof fetch,
    });
    expect(out).toEqual({
      ok: true,
      text: 'Hello,\n\nhow are you?',
      language: 'en',
    });
    const [url, init] = (
      fetcher.mock.calls as unknown as [string, RequestInit][]
    )[0];
    expect(url).toBe('http://whisper:8000/v1/audio/transcriptions');
    const form = init.body as FormData;
    expect(form.get('model')).toBe('Systran/faster-whisper-large-v3');
    expect((form.get('file') as File).name).toBe('a.mp3');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer k');
  });

  it('turns failures into codes, retrying only what may pass later', async () => {
    const as = (r: Response | Error) =>
      vi.fn(async () => {
        if (r instanceof Error) throw r;
        return r;
      }) as unknown as typeof fetch;
    const run = (f: typeof fetch) =>
      transcribeAudio(cfg, audio, 'a.mp3', { timeoutMs: 5000, fetcher: f });
    expect(await run(as(new Response('no', { status: 401 })))).toEqual({
      ok: false,
      code: 'refused',
      retry: false,
    });
    expect(await run(as(new Response('busy', { status: 503 })))).toEqual({
      ok: false,
      code: 'rejected',
      retry: true,
    });
    expect(await run(as(new Response('bad', { status: 400 })))).toEqual({
      ok: false,
      code: 'rejected',
      retry: false,
    });
    expect(await run(as(new TypeError('fetch failed')))).toEqual({
      ok: false,
      code: 'unreachable',
      retry: true,
    });
    expect(await run(as(Response.json({ text: '   ' })))).toEqual({
      ok: false,
      code: 'empty',
      retry: false,
    });
    expect(await run(as(Response.json({ nope: 1 })))).toEqual({
      ok: false,
      code: 'bad_answer',
      retry: true,
    });
    expect(
      await transcribeAudio(
        cfg,
        new Uint8Array(TRANSCRIBE_MAX_BYTES + 1),
        'a.mp3',
        { timeoutMs: 5000 }
      )
    ).toEqual({ ok: false, code: 'too_large', retry: false });
  });

  it('tidies and names languages', () => {
    expect(tidyTranscript('a\t\tb')).toBe('a b');
    expect(normaliseLanguage('Arabic')).toBe('ar');
    expect(normaliseLanguage('ar')).toBe('ar');
    expect(normaliseLanguage('Klingon dialect')).toBeNull();
  });
});

describe('dueCandidates', () => {
  const rec = (id: string, fetched: string) => ({
    call_id: id,
    account_id: ACC,
    storage_path: `account-${ACC}/${id}.mp3`,
    bytes: 1000,
    fetched_at: fetched,
  });

  it('takes new ones oldest first, retries a failure after an hour, and stops at the limit', () => {
    const recs = [rec(CALL_B, ago(10)), rec(CALL_A, ago(20))];
    expect(dueCandidates(recs, [], NOW).map((c) => c.callId)).toEqual([
      CALL_A,
      CALL_B,
    ]);
    const t = (status: string, attempts: number, min: number) => [
      { call_id: CALL_A, status, attempts, updated_at: ago(min) },
    ];
    const ids = (rows: ReturnType<typeof t>) =>
      dueCandidates([rec(CALL_A, ago(90))], rows, NOW).map((c) => c.callId);
    expect(ids(t('done', 1, 500))).toEqual([]);
    expect(ids(t('failed', 1, 30))).toEqual([]);
    expect(ids(t('failed', 1, 61))).toEqual([CALL_A]);
    expect(ids(t('failed', TRANSCRIBE_MAX_ATTEMPTS, 500))).toEqual([]);
    expect(ids(t('working', 1, 10))).toEqual([]);
    expect(ids(t('working', 1, 31))).toEqual([CALL_A]);
  });
});

/** A fake of the few supabase calls the step makes. */
function fakeDb(opts: {
  enabled?: string[];
  recordings?: Record<string, unknown>[];
  transcripts?: Record<string, unknown>[];
  playable?: boolean;
  audio?: Uint8Array | null;
  settingsError?: boolean;
  usageInsert?: 'throws';
}) {
  const writes: Array<{ op: string; row: Record<string, unknown> }> = [];
  const usageRows: Record<string, unknown>[] = [];
  const rpc = vi.fn(async () => ({ data: opts.playable ?? true, error: null }));
  const download = vi.fn(async () =>
    opts.audio === null
      ? { data: null, error: { message: 'missing' } }
      : {
          data: new Blob([(opts.audio ?? new Uint8Array([9])) as BlobPart]),
          error: null,
        }
  );
  const from = (table: string) => {
    const result = () => {
      if (table === 'pbx_settings')
        return opts.settingsError
          ? { data: null, error: { message: 'column does not exist' } }
          : {
              data: (opts.enabled ?? [ACC]).map((a) => ({ account_id: a })),
              error: null,
            };
      if (table === 'call_recordings')
        return { data: opts.recordings ?? [], error: null };
      return { data: opts.transcripts ?? [], error: null };
    };
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'is', 'gte', 'order'])
      q[m] = () => q;
    q.limit = async () => result();
    q.then = (res: (v: unknown) => unknown) =>
      Promise.resolve(result()).then(res);
    q.insert = async (row: Record<string, unknown>) => {
      if (table !== 'ai_usage_log') throw new Error(`insert into ${table}`);
      if (opts.usageInsert === 'throws') throw new Error('db down');
      usageRows.push(row);
      return { error: null };
    };
    q.upsert = async (row: Record<string, unknown>) => {
      writes.push({ op: 'upsert', row });
      return { error: null };
    };
    q.update = (row: Record<string, unknown>) => {
      writes.push({ op: 'update', row });
      const u = {
        eq: () => u,
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve({ error: null }).then(r),
      };
      return u;
    };
    return q;
  };
  const db = {
    from,
    rpc,
    storage: { from: () => ({ download }) },
  } as unknown as SupabaseClient;
  return { db, writes, rpc, download, usageRows };
}

const RECS = [
  {
    call_id: CALL_A,
    account_id: ACC,
    storage_path: `account-${ACC}/2026/a.mp3`,
    bytes: 1000,
    fetched_at: ago(30),
  },
  {
    call_id: CALL_B,
    account_id: ACC,
    storage_path: `account-${ACC}/2026/b.mp3`,
    bytes: 1000,
    fetched_at: ago(20),
  },
];

describe('transcribePendingRecordings', () => {
  const run = (db: SupabaseClient, extra: Record<string, unknown> = {}) =>
    transcribePendingRecordings({
      db,
      now: () => NOW,
      deadline: NOW + 45_000,
      env: ENV,
      ...extra,
    });

  it('does nothing without the service, or with nothing switched on', async () => {
    const { db, rpc } = fakeDb({ recordings: RECS });
    expect(
      await transcribePendingRecordings({
        db,
        now: () => NOW,
        deadline: NOW + 45_000,
        env: {},
      })
    ).toMatchObject({ idle: 'not_configured' });
    expect(await run(fakeDb({ enabled: [] }).db)).toMatchObject({
      idle: 'none_due',
    });
    expect(await run(fakeDb({ settingsError: true }).db)).toMatchObject({
      idle: 'none_due',
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('transcribes the oldest due recording, one per run', async () => {
    const { db, writes, rpc, download } = fakeDb({ recordings: RECS });
    const fetcher = vi.fn(async () =>
      Response.json({ text: 'Marhaba', language: 'ar' })
    );
    const out = await run(db, { fetcher });
    expect(out).toEqual({ done: 1, failed: 0, skipped: 0 });
    expect(rpc).toHaveBeenCalledWith('pbx_recording_playable', {
      p_call_id: CALL_A,
    });
    expect(download).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(writes[0]).toMatchObject({
      op: 'upsert',
      row: { call_id: CALL_A, status: 'working', attempts: 1 },
    });
    expect(writes[1]).toMatchObject({
      op: 'update',
      row: { status: 'done', body: 'Marhaba', language: 'ar' },
    });
  });

  it('skips a recording playback would refuse, and leaves no row', async () => {
    const { db, writes } = fakeDb({
      recordings: RECS.slice(0, 1),
      playable: false,
    });
    const fetcher = vi.fn();
    expect(await run(db, { fetcher })).toEqual({
      done: 0,
      failed: 0,
      skipped: 1,
    });
    expect(writes).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('records a failure as a code', async () => {
    const { db, writes } = fakeDb({ recordings: RECS.slice(0, 1) });
    const fetcher = vi.fn(
      async () => new Response('the caller said: secret', { status: 400 })
    );
    expect(await run(db, { fetcher })).toEqual({
      done: 0,
      failed: 1,
      skipped: 0,
    });
    expect(writes.at(-1)?.row).toMatchObject({
      status: 'failed',
      error: 'rejected',
      attempts: TRANSCRIBE_MAX_ATTEMPTS,
    });
    expect(JSON.stringify(writes)).not.toContain('secret');
  });

  it('starts nothing when the run is nearly out of time', async () => {
    const { db, rpc } = fakeDb({ recordings: RECS });
    const out = await transcribePendingRecordings({
      db,
      now: () => NOW,
      deadline: NOW + 5_000,
      env: ENV,
    });
    expect(out.idle).toBe('none_due');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('sends audio to OpenAI only past the transfer rule', async () => {
    const env = { CALL_TRANSCRIBE_URL: 'https://api.openai.com' };
    const refused = vi.fn(async () => false);
    const { db, writes } = fakeDb({ recordings: RECS.slice(0, 1) });
    const fetcher = vi.fn();
    const out = await transcribePendingRecordings({
      db,
      now: () => NOW,
      deadline: NOW + 45_000,
      env,
      fetcher: fetcher as unknown as typeof fetch,
      transferCheck: refused,
    });
    expect(out.failed).toBe(1);
    expect(refused).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACC,
        destination: 'openai',
        purpose: 'call_transcript',
      })
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(writes.at(-1)?.row).toMatchObject({ error: 'transfer_refused' });
    // The rule's own error type, for the route that maps it.
    expect(
      new AiError('x', { code: 'transfer_basis_required' })
    ).toBeInstanceOf(Error);
  });
});

// Migration 369: a call sent to OpenAI records one ai_usage_log outcome
// with its cost; the operator's own service records none.
describe('transcription usage', () => {
  const OPENAI = { CALL_TRANSCRIBE_URL: 'https://api.openai.com' };
  const run = (
    db: SupabaseClient,
    env: Record<string, string>,
    answer: () => Response
  ) =>
    transcribePendingRecordings({
      db,
      now: () => NOW,
      deadline: NOW + 45_000,
      env,
      fetcher: vi.fn(async () => answer()) as unknown as typeof fetch,
      transferCheck: vi.fn(async () => true),
    });

  it('prices audio by the minute, and an unknown model or length at 0', () => {
    expect(transcribeCostUsd('whisper-1', 90)).toBe(0.009);
    // Token-priced models are not priced per minute here.
    expect(transcribeCostUsd('gpt-4o-transcribe', 60)).toBe(0);
    expect(transcribeCostUsd('gpt-4o-mini-transcribe', 120)).toBe(0);
    expect(transcribeCostUsd('some-new-model', 600)).toBe(0);
    expect(transcribeCostUsd('whisper-1', null)).toBe(0);
  });

  it('logs one call_transcribe row with its cost for an OpenAI transcript', async () => {
    const { db, usageRows } = fakeDb({ recordings: RECS });
    const out = await run(db, OPENAI, () =>
      Response.json({ text: 'Marhaba', language: 'ar', duration: 90 })
    );
    expect(out).toEqual({ done: 1, failed: 0, skipped: 0 });
    expect(usageRows).toEqual([
      {
        account_id: ACC,
        conversation_id: null,
        mode: 'call_transcribe',
        provider: 'openai',
        model: 'whisper-1',
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost_usd: 0.009,
      },
    ]);
  });

  it('keeps the tokens a gpt-4o transcribe model reports', async () => {
    const { db, usageRows } = fakeDb({ recordings: RECS });
    await run(
      db,
      { ...OPENAI, CALL_TRANSCRIBE_MODEL: 'gpt-4o-mini-transcribe' },
      () =>
        Response.json({
          text: 'Hello',
          usage: {
            type: 'tokens',
            input_tokens: 40,
            output_tokens: 10,
            total_tokens: 50,
          },
        })
    );
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({
      model: 'gpt-4o-mini-transcribe',
      prompt_tokens: 40,
      completion_tokens: 10,
      total_tokens: 50,
      // No audio length given: counted, not priced.
      cost_usd: 0,
    });
  });

  it('logs one row for a billed failure, none for a provider error', async () => {
    const billed = fakeDb({ recordings: RECS });
    expect(
      await run(billed.db, OPENAI, () =>
        Response.json({ text: '   ', duration: 30 })
      )
    ).toEqual({ done: 0, failed: 1, skipped: 0 });
    expect(billed.usageRows).toHaveLength(1);
    expect(billed.usageRows[0]).toMatchObject({
      mode: 'call_transcribe',
      cost_usd: 0.003,
    });

    const refused = fakeDb({ recordings: RECS });
    expect(
      await run(
        refused.db,
        OPENAI,
        () => new Response('server error', { status: 500 })
      )
    ).toEqual({ done: 0, failed: 1, skipped: 0 });
    expect(refused.usageRows).toEqual([]);
    expect(refused.writes.at(-1)?.row).toMatchObject({ error: 'rejected' });
  });

  it("logs nothing for the operator's own service", async () => {
    const { db, usageRows } = fakeDb({ recordings: RECS });
    const out = await run(db, ENV, () =>
      Response.json({ text: 'Marhaba', duration: 90 })
    );
    expect(out.done).toBe(1);
    expect(usageRows).toEqual([]);
  });

  it('still saves the transcript when the usage log fails', async () => {
    const { db, writes } = fakeDb({
      recordings: RECS,
      usageInsert: 'throws',
    });
    const out = await run(db, OPENAI, () =>
      Response.json({ text: 'Marhaba', duration: 90 })
    );
    expect(out).toEqual({ done: 1, failed: 0, skipped: 0 });
    expect(writes.at(-1)).toMatchObject({
      op: 'update',
      row: { status: 'done', body: 'Marhaba' },
    });
  });
});
