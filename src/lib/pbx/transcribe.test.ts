// Call transcripts (357): the service config, the client, which
// recordings are due, and the cron step's rules: off until configured
// and switched on, the playback rule decides, one per run, a failure is
// a code (never the service's words), OpenAI passes the transfer rule.
import { createServer as createHttpServer } from 'node:http';
import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AiError } from '@/lib/ai/types';

import {
  TRANSCRIBE_MAX_ATTEMPTS,
  TRANSCRIBE_MAX_BYTES,
  TRANSCRIBE_MAX_PAGES,
  TRANSCRIBE_PAGE_SIZE,
  dueCandidates,
  transcribeCostUsd,
  normaliseLanguage,
  readTranscribeConfig,
  serviceAnswers,
  staysInHouse,
  tidyTranscript,
  transcribeAudio,
  transcribePendingRecordings,
  transcribeRecording,
  type TranscribeConfig,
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

  it.each([
    ['http://127.0.0.1:8092', true],
    ['http://speech:8092', true],
    ['http://10.0.0.5:9000', true],
    ['https://192.168.1.20', true],
    ['https://stt.example.com', false],
    ['https://api.openai.com', false],
  ])('knows whether %s is on our own network', (url, inHouse) => {
    const cfg = readTranscribeConfig({ CALL_TRANSCRIBE_URL: url })!;
    expect(staysInHouse(cfg)).toBe(inHouse);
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
      code: 'unavailable',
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
    // Connected, then silent for as long as Node waits by itself.
    const cause = { code: 'UND_ERR_HEADERS_TIMEOUT' };
    expect(await run(as(new TypeError('fetch failed', { cause })))).toEqual({
      ok: false,
      code: 'timeout',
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

  it('reads an error told in a 200, as our speech server does after 5 seconds', async () => {
    const run = (body: unknown) =>
      transcribeAudio(cfg, audio, 'a.mp3', {
        timeoutMs: 5000,
        fetcher: (async () => Response.json(body)) as typeof fetch,
      });
    expect(await run({ error: 'unreadable_audio' })).toEqual({
      ok: false,
      code: 'rejected',
      retry: false,
    });
    expect(await run({ error: 'model_failed' })).toEqual({
      ok: false,
      code: 'bad_answer',
      retry: true,
    });
  });

  // Real sockets: the codes behind "fetch failed" are Node's own.
  describe('over the network', () => {
    const servers: Server[] = [];
    afterEach(() => servers.splice(0).forEach((s) => s.close()));
    /** A service whose connections `on` treats as it likes. */
    const service = async (on: (c: Socket) => void) => {
      const server = createServer((c) => {
        c.on('error', () => {});
        on(c);
      });
      servers.push(server);
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address() as AddressInfo;
      return readTranscribeConfig({
        CALL_TRANSCRIBE_URL: `http://127.0.0.1:${port}`,
      })!;
    };
    const send = (
      to: TranscribeConfig,
      opts: { timeoutMs?: number; signal?: AbortSignal } = {}
    ) => transcribeAudio(to, audio, 'a.mp3', { timeoutMs: 5000, ...opts });
    const HEAD =
      'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n' +
      'transfer-encoding: chunked\r\n\r\n1\r\n \r\n';
    const failure = (code: string) => ({ ok: false, code, retry: true });
    const answered = { answered: true };

    it('tells a service that breaks down from one that is not there', async () => {
      const closes = await service((c) => c.once('data', () => c.destroy()));
      const resets = await service((c) =>
        c.once('data', () => c.resetAndDestroy())
      );
      expect(await send(closes)).toEqual(failure('cut_off'));
      expect(await send(resets)).toEqual(failure('cut_off'));
      expect(await serviceAnswers(closes)).toBe(false);
      const gone = await service(() => {});
      await new Promise((r) => servers.pop()!.close(r));
      expect(await send(gone)).toEqual(failure('unreachable'));
      expect(await serviceAnswers(gone)).toBe(false);
    });

    it('takes any answer for a sign of life', async () => {
      const at = await service((c) =>
        c.once('data', () =>
          c.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n')
        )
      );
      expect(await serviceAnswers(at)).toBe(true);
    });

    it('an answer that breaks off, or does not end in time', async () => {
      const breaks = await service((c) =>
        c.once('data', () => {
          c.write(HEAD);
          setTimeout(() => c.destroy(), 20);
        })
      );
      expect(await send(breaks)).toEqual({
        ...failure('bad_answer'),
        ...answered,
      });
      const hangs = await service((c) => c.once('data', () => c.write(HEAD)));
      expect(await send(hangs, { timeoutMs: 150 })).toEqual({
        ...failure('timeout'),
        ...answered,
      });
    });

    it.each([
      ['before the answer', '', {}],
      ['in the middle of it', HEAD, answered],
    ])('hangs up when told to stop %s', async (_, start, more) => {
      const stop = new AbortController();
      const hungUp = vi.fn();
      const at = await service((c) => {
        c.on('close', hungUp);
        c.once('data', () => {
          if (start) c.write(start);
          setTimeout(() => stop.abort(), 50);
        });
      });
      expect(await send(at, { signal: stop.signal })).toEqual({
        ...failure('stopped'),
        ...more,
      });
      await vi.waitFor(() => expect(hungUp).toHaveBeenCalled());
      // Nothing is sent once stopped.
      expect(await send(at, { signal: stop.signal })).toEqual(
        failure('stopped')
      );
      expect(hungUp).toHaveBeenCalledTimes(1);
    });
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
    for (const m of [
      'select',
      'eq',
      'neq',
      'in',
      'is',
      'gte',
      'lt',
      'order',
      'range',
    ])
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

  it('skips a recording playback would refuse, leaving a row that rotates', async () => {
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
    // Not settled: no try used, so it is checked again later.
    expect(writes).toEqual([
      {
        op: 'upsert',
        row: expect.objectContaining({
          call_id: CALL_A,
          status: 'failed',
          attempts: 0,
          error: 'unplayable',
        }),
      },
    ]);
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

/**
 * A fake that applies the filters the step sends, over in-memory
 * call_recordings and call_transcripts tables, so a test can see which
 * rows a read leaves out (the stub above answers every read the same).
 */
function tableDb(opts: {
  recordings: Record<string, unknown>[];
  transcripts: Record<string, unknown>[];
  playable: (callId: string) => boolean;
  /** The database's now(): stamps updated_at as 357's trigger does. */
  clock?: () => number;
}) {
  const stamp = () => new Date((opts.clock ?? (() => NOW))()).toISOString();
  const tables: Record<string, Record<string, unknown>[]> = {
    pbx_settings: [{ account_id: ACC, transcripts_enabled: true }],
    call_recordings: opts.recordings,
    call_transcripts: opts.transcripts,
  };
  const rpc = vi.fn(async (_fn: string, args: { p_call_id: string }) => ({
    data: opts.playable(args.p_call_id),
    error: null,
  }));
  const hasTranscript = (id: unknown) =>
    tables.call_transcripts.some((t) => t.call_id === id);
  const from = (table: string) => {
    const tests: Array<(r: Record<string, unknown>) => boolean> = [];
    const orders: Array<[string, boolean]> = [];
    let window: [number, number] = [0, Infinity];
    // Set by update(): the filters then pick the rows it writes.
    let pending: Record<string, unknown> | null = null;
    const q: Record<string, unknown> = {};
    const chain =
      (f: (...a: never[]) => (r: Record<string, unknown>) => boolean) =>
      (...a: never[]) => {
        tests.push(f(...a));
        return q;
      };
    q.select = () => q;
    q.eq = chain((c: string, v: unknown) => (r) => r[c] === v);
    q.neq = chain((c: string, v: unknown) => (r) => r[c] !== v);
    q.lt = chain((c: string, v: number) => (r) => (r[c] as number) < v);
    q.gte = chain((c: string, v: string) => (r) => String(r[c]) >= v);
    q.in = chain(
      (c: string, v: unknown[]) => (r) => v.includes(r[c] as unknown)
    );
    // An embedded table compared with null is PostgREST's anti-join.
    q.is = chain((c: string) =>
      c === 'call_transcripts'
        ? (r) => !hasTranscript(r.call_id)
        : (r) => r[c] == null
    );
    q.order = (c: string, o: { ascending: boolean }) => {
      orders.push([c, o.ascending]);
      return q;
    };
    q.limit = (n: number) => {
      window = [0, n];
      return q;
    };
    q.range = (a: number, b: number) => {
      window = [a, b + 1];
      return q;
    };
    q.then = (res: (v: unknown) => unknown) => {
      const rows = tables[table].filter((r) => tests.every((t) => t(r)));
      if (pending) {
        for (const r of rows)
          Object.assign(r, pending, { updated_at: stamp() });
        return Promise.resolve({ error: null }).then(res);
      }
      rows.sort((x, y) => {
        for (const [c, asc] of orders) {
          const d = String(x[c]).localeCompare(String(y[c]));
          if (d) return asc ? d : -d;
        }
        return 0;
      });
      return Promise.resolve({
        data: rows.slice(window[0], window[1]),
        error: null,
      }).then(res);
    };
    q.upsert = async (
      row: Record<string, unknown>,
      o?: { ignoreDuplicates?: boolean }
    ) => {
      const t = tables.call_transcripts;
      const i = t.findIndex((r) => r.call_id === row.call_id);
      if (i >= 0) {
        if (!o?.ignoreDuplicates)
          t[i] = { ...t[i], ...row, updated_at: stamp() };
      } else t.push({ ...row, updated_at: stamp() });
      return { error: null };
    };
    // An update takes the same filters, then writes the rows they keep.
    q.update = (row: Record<string, unknown>) => {
      pending = row;
      return q;
    };
    return q;
  };
  const download = vi.fn(async () => ({
    data: new Blob([new Uint8Array([9]) as BlobPart]),
    error: null,
  }));
  const db = {
    from,
    rpc,
    storage: { from: () => ({ download }) },
  } as unknown as SupabaseClient;
  return { db, rpc, transcripts: tables.call_transcripts };
}

describe('transcribePendingRecordings over a full window', () => {
  // Recording i was fetched i minutes after the first, all in the window.
  const callId = (i: number) =>
    `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const recordings = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      call_id: callId(i + 1),
      account_id: ACC,
      storage_path: `account-${ACC}/2026/${i + 1}.mp3`,
      bytes: 1000,
      erased_at: null,
      fetched_at: ago(5000 - i),
    }));
  const settled = (from: number, to: number, status: string, attempts = 1) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({
      call_id: callId(from + i),
      account_id: ACC,
      status,
      attempts,
      updated_at: ago(600),
    }));
  const run = (db: SupabaseClient) =>
    transcribePendingRecordings({
      db,
      now: () => NOW,
      deadline: NOW + 45_000,
      env: ENV,
      fetcher: vi.fn(async () =>
        Response.json({ text: 'Marhaba', language: 'ar' })
      ) as unknown as typeof fetch,
    });
  const doneIds = (rows: Record<string, unknown>[]) =>
    rows.filter((t) => t.body === 'Marhaba').map((t) => t.call_id);

  it('transcribes the next new call once the 50 oldest are done', async () => {
    const { db, transcripts } = tableDb({
      recordings: recordings(60),
      transcripts: settled(1, 50, 'done'),
      playable: () => true,
    });
    expect(await run(db)).toEqual({ done: 1, failed: 0, skipped: 0 });
    expect(doneIds(transcripts)).toEqual([callId(51)]);
  });

  it('pages past failed-for-good and unplayable recordings at the front', async () => {
    // 1-30 out of tries, 31-90 refused by playback, 91 the first due.
    const { db, rpc, transcripts } = tableDb({
      recordings: recordings(120),
      transcripts: settled(1, 30, 'failed', TRANSCRIBE_MAX_ATTEMPTS),
      playable: (id) => id >= callId(91),
    });
    expect(await run(db)).toEqual({ done: 1, failed: 0, skipped: 60 });
    expect(doneIds(transcripts)).toEqual([callId(91)]);
    // Neither a settled recording nor one past the one sent is checked.
    expect(rpc).toHaveBeenCalledTimes(61);
    expect(rpc).not.toHaveBeenCalledWith('pbx_recording_playable', {
      p_call_id: callId(1),
    });
  });

  it('retries a failure with tries left among finished ones', async () => {
    const { db, transcripts } = tableDb({
      recordings: recordings(60),
      transcripts: [...settled(1, 59, 'done'), ...settled(60, 60, 'failed', 1)],
      playable: () => true,
    });
    expect(await run(db)).toEqual({ done: 1, failed: 0, skipped: 0 });
    expect(transcripts.find((t) => t.call_id === callId(60))).toMatchObject({
      status: 'done',
      attempts: 2,
    });
  });

  it('settles failures whose recording is erased or past the window, and retries the next', async () => {
    // 1-25 erased and 26-50 fetched before the window, each with an
    // older failure than 51's, so they fill the 50-row retry read.
    const recs = recordings(51).map((r, i) =>
      i < 25
        ? { ...r, erased_at: ago(700) }
        : i < 50
          ? { ...r, fetched_at: ago(15 * 1440) }
          : r
    );
    const old = settled(1, 50, 'failed', 1).map((t, i) => ({
      ...t,
      updated_at: ago(900 - i),
    }));
    const { db, rpc, transcripts } = tableDb({
      recordings: recs,
      transcripts: [...old, ...settled(51, 51, 'failed', 1)],
      playable: () => true,
    });
    expect(await run(db)).toEqual({ done: 1, failed: 50, skipped: 0 });
    expect(doneIds(transcripts)).toEqual([callId(51)]);
    expect(rpc).toHaveBeenCalledTimes(1);
    const byId = (i: number) =>
      transcripts.find((t) => t.call_id === callId(i));
    expect(byId(1)).toMatchObject({
      status: 'failed',
      error: 'gone',
      attempts: TRANSCRIBE_MAX_ATTEMPTS,
    });
    expect(byId(50)).toMatchObject({
      status: 'failed',
      error: 'expired',
      attempts: TRANSCRIBE_MAX_ATTEMPTS,
    });
    // Settled for good: the next run reads none of them.
    expect(await run(db)).toEqual({
      done: 0,
      failed: 0,
      skipped: 0,
      idle: 'none_due',
    });
  });

  it('rotates failures playback refuses to the back, and retries a newer one', async () => {
    // 1-50 failed long ago and refused by playback now; 51 failed later.
    const old = settled(1, 50, 'failed', 1).map((t, i) => ({
      ...t,
      updated_at: ago(900 - i),
    }));
    let clock = NOW;
    const { db, transcripts } = tableDb({
      recordings: recordings(51),
      transcripts: [...old, ...settled(51, 51, 'failed', 1)],
      playable: (id) => id === callId(51),
      clock: () => clock,
    });
    const runAt = (t: number) =>
      transcribePendingRecordings({
        db,
        now: () => t,
        deadline: t + 45_000,
        env: ENV,
        fetcher: vi.fn(async () =>
          Response.json({ text: 'Marhaba', language: 'ar' })
        ) as unknown as typeof fetch,
      });
    const first = await runAt(clock);
    clock += 5 * 60_000;
    const second = await runAt(clock);
    expect(first.done + second.done).toBe(1);
    expect(doneIds(transcripts)).toEqual([callId(51)]);
    // Rotated, not settled: no try used, the reason recorded.
    expect(transcripts.find((t) => t.call_id === callId(1))).toMatchObject({
      status: 'failed',
      attempts: 1,
      error: 'unplayable',
      updated_at: new Date(NOW).toISOString(),
    });
  });

  it('gives a new unplayable recording a rotating row, and transcribes it once it plays', async () => {
    let clock = NOW;
    let held = true;
    const { db, rpc, transcripts } = tableDb({
      recordings: recordings(1),
      transcripts: [],
      playable: () => !held,
      clock: () => clock,
    });
    const runAt = (t: number) =>
      transcribePendingRecordings({
        db,
        now: () => t,
        deadline: t + 45_000,
        env: ENV,
        fetcher: vi.fn(async () =>
          Response.json({ text: 'Marhaba', language: 'ar' })
        ) as unknown as typeof fetch,
      });
    expect(await runAt(clock)).toMatchObject({ done: 0, skipped: 1 });
    expect(transcripts).toEqual([
      expect.objectContaining({
        call_id: callId(1),
        status: 'failed',
        attempts: 0,
        error: 'unplayable',
      }),
    ]);
    // Not checked again by every run: the next one within the hour
    // leaves it alone.
    clock += 5 * 60_000;
    expect(await runAt(clock)).toMatchObject({ idle: 'none_due' });
    expect(rpc).toHaveBeenCalledTimes(1);
    // The hold is lifted: after the hour it is transcribed.
    held = false;
    clock += 61 * 60_000;
    expect(await runAt(clock)).toMatchObject({ done: 1 });
    expect(transcripts[0]).toMatchObject({
      status: 'done',
      body: 'Marhaba',
      attempts: 1,
    });
  });

  it('checks at most a bounded number of refused recordings a run', async () => {
    const cap = TRANSCRIBE_PAGE_SIZE * TRANSCRIBE_MAX_PAGES;
    const { db, rpc } = tableDb({
      recordings: recordings(cap + 5),
      transcripts: [],
      playable: () => false,
    });
    expect(await run(db)).toEqual({ done: 0, failed: 0, skipped: cap });
    expect(rpc).toHaveBeenCalledTimes(cap);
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

  it('logs a row when OpenAI answered 200 and the text came too late', async () => {
    const { db, usageRows, writes } = fakeDb({ recordings: RECS });
    const late = new ReadableStream({
      start: (c) => c.error(new DOMException('late', 'TimeoutError')),
    });
    expect(await run(db, OPENAI, () => new Response(late))).toEqual({
      done: 0,
      failed: 1,
      skipped: 0,
    });
    expect(writes.at(-1)?.row).toMatchObject({ error: 'timeout' });
    expect(usageRows).toHaveLength(1);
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

describe('transcribeRecording', () => {
  const cfg = readTranscribeConfig(ENV)!;
  const recording = {
    callId: CALL_A,
    accountId: ACC,
    storagePath: `account-${ACC}/2026/a.mp3`,
    bytes: 1000,
    attempts: 0,
  };
  const answer = (r: () => Response) => vi.fn(async () => r()) as typeof fetch;

  /** fakeDb, with the claim refused by the database. */
  const refusing = (code: string) => {
    const fake = fakeDb({ recordings: RECS.slice(0, 1) });
    const from = fake.db.from.bind(fake.db);
    fake.db.from = ((table: string) => {
      const q = from(table);
      if (table === 'call_transcripts')
        Object.assign(q, { upsert: async () => ({ error: { code } }) });
      return q;
    }) as typeof fake.db.from;
    return fake;
  };

  it('asks for the time left only once the audio is here', async () => {
    const { db, download } = fakeDb({});
    const timeoutMs = vi.fn(() => {
      expect(download).toHaveBeenCalledTimes(1);
      return 5000;
    });
    expect(
      await transcribeRecording(db, cfg, recording, {
        timeoutMs,
        fetcher: answer(() => Response.json({ text: 'Marhaba' })),
      })
    ).toEqual({ ok: true });
    expect(timeoutMs).toHaveBeenCalledTimes(1);
  });

  // Storage's own client against a server that stops sending.
  it.each([
    ['before the file', false],
    ['in the middle of it', true],
  ])('hangs up on Storage when told to stop %s', async (_, begun) => {
    const stop = new AbortController();
    const saved: unknown[] = [];
    const server = createHttpServer((req, res) => {
      if (req.url!.startsWith('/storage/')) {
        if (begun) res.writeHead(200).write('audio');
        setTimeout(() => stop.abort(), 50);
        return;
      }
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        saved.push(JSON.parse(body));
        res.writeHead(201).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const fetcher = vi.fn();
    expect(
      await transcribeRecording(
        createClient(`http://127.0.0.1:${port}`, 'key'),
        cfg,
        recording,
        { timeoutMs: () => 5000, fetcher, signal: stop.signal }
      )
    ).toEqual({ ok: false, code: 'stopped', retry: true });
    server.closeAllConnections();
    server.close();
    expect(fetcher).not.toHaveBeenCalled();
    // Not left as 'working', which would keep it waiting for half an hour.
    expect(saved).toMatchObject([
      { status: 'working' },
      { status: 'failed', error: 'stopped' },
    ]);
  });

  it('never writes more tries than the column holds', async () => {
    const { db, writes } = fakeDb({});
    expect(
      await transcribeRecording(
        db,
        cfg,
        { ...recording, attempts: 10 },
        {
          timeoutMs: () => 5000,
          fetcher: answer(() => new Response('busy', { status: 503 })),
        }
      )
    ).toEqual({ ok: false, code: 'unavailable', retry: true });
    expect(writes.map((w) => w.row.attempts)).toEqual([10, 10]);
  });

  it.each([
    ['an erased recording', '23503', false],
    ['a database that does not answer', '57014', true],
  ])('sends nothing when the claim fails for %s', async (_, code, retry) => {
    const { db, download } = refusing(code);
    const fetcher = vi.fn();
    expect(
      await transcribeRecording(db, cfg, recording, {
        timeoutMs: () => 5000,
        fetcher,
      })
    ).toEqual({ ok: false, code: 'gone', retry });
    expect(download).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    // The phone system's step passes over either and goes on.
    expect(
      await transcribePendingRecordings({
        db,
        now: () => NOW,
        deadline: NOW + 45_000,
        env: ENV,
        fetcher,
      })
    ).toEqual({ done: 0, failed: 0, skipped: 1 });
  });
});
