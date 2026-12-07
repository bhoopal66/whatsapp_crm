import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  EXTRACTOR_ANSWER_ALLOWANCE_BYTES,
  EXTRACTOR_RESPONSE_MAX_BYTES,
  extractHistory,
  extractorAnswerBound,
  extractorConfig,
  ExtractorPartError,
  sweepStaleWaHistoryTempDirs,
  WA_HISTORY_DISK_RESERVE_DEFAULT_BYTES,
  waHistoryDiskReserveBytes,
  type ExtractorFilePart,
  type ExtractRequest,
  type StatfsImpl,
} from './extractor-client';

const CONFIG = { url: 'http://wa-extractor:8091', token: 'tok-123' };
const KEY = 'ab'.repeat(32);
const GiB = 1024 ** 3;

/** A volume with `free` bytes available. */
const volume =
  (free: number): StatfsImpl =>
  async () => ({ bavail: free / 4096, bsize: 4096 });
const BASE = { config: CONFIG, statfsImpl: volume(1024 * GiB) };

function part(data: Buffer | string, chunk = 4): ExtractorFilePart {
  const buf = Buffer.from(data);
  return {
    size: buf.byteLength,
    open: async () => {
      let at = 0;
      return new ReadableStream<Uint8Array>({
        pull(c) {
          if (at >= buf.byteLength) return c.close();
          c.enqueue(new Uint8Array(buf.subarray(at, at + chunk)));
          at += chunk;
        },
      });
    },
  };
}

function req(over: Partial<ExtractRequest> = {}): ExtractRequest {
  return {
    source: 'android_crypt15',
    phone: '971500000001',
    key: KEY,
    backup: part('backup-bytes'),
    ...over,
  };
}

/** Drains the request body like a server would, then answers. */
function fetchAnswering(res: () => Response) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = init?.body as ReadableStream<Uint8Array>;
    const reader = body.getReader();
    for (;;) if ((await reader.read()).done) break;
    return res();
  });
}

const cleanup: string[] = [];
/** Each test's own work directory: nothing here touches the real tmpdir. */
let workDir = '';
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'wa-xt-test-'));
  cleanup.push(workDir);
  vi.stubEnv('WA_HISTORY_WORK_DIR', workDir);
  vi.stubEnv('WA_HISTORY_DISK_RESERVE_BYTES', '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  const { rm } = await import('node:fs/promises');
  for (const d of cleanup.splice(0))
    await rm(d, { recursive: true, force: true });
});

describe('extractorConfig', () => {
  it('is unset unless both URL and token are set, and refuses public http', () => {
    expect(extractorConfig({})).toBeNull();
    expect(extractorConfig({ WA_EXTRACTOR_URL: 'http://x:1' })).toBeNull();
    expect(extractorConfig({ WA_EXTRACTOR_TOKEN: 't' })).toBeNull();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      extractorConfig({
        WA_EXTRACTOR_URL: 'http://extractor.example.com',
        WA_EXTRACTOR_TOKEN: 't',
      })
    ).toBeNull();
    err.mockRestore();
    expect(
      extractorConfig({
        WA_EXTRACTOR_URL: ' http://wa-extractor:8091/ ',
        WA_EXTRACTOR_TOKEN: ' t ',
      })
    ).toEqual({ url: 'http://wa-extractor:8091', token: 't' });
    expect(
      extractorConfig({
        WA_EXTRACTOR_URL: 'https://extractor.example.com',
        WA_EXTRACTOR_TOKEN: 't',
      })
    ).toEqual({ url: 'https://extractor.example.com', token: 't' });
  });
});

describe('extractHistory', () => {
  it('streams a multipart body with an exact length to a real server and saves the zip 0700', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 7);
    let seen: { headers: Record<string, unknown>; body: Buffer } | null = null;
    const server = createServer((r, s) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => {
        seen = { headers: r.headers, body: Buffer.concat(chunks) };
        s.writeHead(200, { 'content-type': 'application/zip' });
        s.end('PK-zip-bytes');
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const { port } = server.address() as AddressInfo;
    try {
      const out = await extractHistory(
        req({ backup: part(big, 65536), waDb: part('wadb'), media: part('m') }),
        {
          ...BASE,
          config: { url: `http://127.0.0.1:${port}`, token: 'tok-123' },
        }
      );
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      cleanup.push(out.dir);
      expect(readFileSync(out.zipPath, 'utf8')).toBe('PK-zip-bytes');
      expect(statSync(out.dir).mode & 0o777).toBe(0o700);
      expect(dirname(out.zipPath)).toBe(out.dir);
      const s = seen!;
      expect(s.headers['transfer-encoding']).toBeUndefined();
      expect(Number(s.headers['content-length'])).toBe(s.body.byteLength);
      expect(s.headers.authorization).toBe('Bearer tok-123');
      const text = s.body.toString('latin1');
      for (const name of ['source', 'phone', 'key', 'backup', 'wa_db', 'media'])
        expect(text).toContain(`name="${name}"`);
      expect(text).not.toContain('name="key_file"');
      expect(text).toContain(KEY);
      expect(s.body.includes(big)).toBe(true);
    } finally {
      server.close();
    }
  });

  it('refuses redirects and posts to /extract', async () => {
    const fetchImpl = fetchAnswering(
      () =>
        new Response('zip', {
          status: 200,
          headers: { 'content-type': 'application/zip' },
        })
    );
    const out = await extractHistory(req(), { ...BASE, fetchImpl });
    expect(out.ok).toBe(true);
    if (out.ok) cleanup.push(out.dir);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://wa-extractor:8091/extract');
    expect(init?.redirect).toBe('error');
    expect((init as { duplex?: string }).duplex).toBe('half');
  });

  it('validates before calling anything', async () => {
    const fetchImpl = vi.fn();
    const run = (r: ExtractRequest) =>
      extractHistory(r, { ...BASE, fetchImpl });
    expect(await run(req({ key: 'short' }))).toEqual({
      ok: false,
      code: 'bad_key',
    });
    expect(await run(req({ key: null }))).toEqual({
      ok: false,
      code: 'key_required',
    });
    expect(await run(req({ keyFile: part('k') }))).toEqual({
      ok: false,
      code: 'bad_request',
    });
    expect(await run(req({ source: 'android_plain' }))).toEqual({
      ok: false,
      code: 'bad_request',
    });
    expect(await run(req({ phone: '+9715' }))).toEqual({
      ok: false,
      code: 'bad_request',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    'unauthorized',
    'too_large',
    'busy',
    'bad_request',
    'bad_key',
    'bad_backup',
    'no_chat',
    'timeout',
    'internal',
  ])('passes the sidecar code %s through', async (code) => {
    const fetchImpl = fetchAnswering(
      () => new Response(JSON.stringify({ error: code }), { status: 422 })
    );
    expect(await extractHistory(req(), { ...BASE, fetchImpl })).toEqual({
      ok: false,
      code,
    });
  });

  it('maps unknown answers to bad_response and network failures to codes', async () => {
    const odd = fetchAnswering(
      () => new Response('{"error":"Traceback (most recent"}', { status: 500 })
    );
    expect(await extractHistory(req(), { ...BASE, fetchImpl: odd })).toEqual({
      ok: false,
      code: 'bad_response',
    });
    const html = fetchAnswering(
      () =>
        new Response('<html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    );
    expect(await extractHistory(req(), { ...BASE, fetchImpl: html })).toEqual({
      ok: false,
      code: 'bad_response',
    });
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await extractHistory(req(), { ...BASE, fetchImpl: down })).toEqual({
      ok: false,
      code: 'unreachable',
    });
    const slow = vi.fn(async () => {
      throw new DOMException('timed out', 'TimeoutError');
    });
    expect(await extractHistory(req(), { ...BASE, fetchImpl: slow })).toEqual({
      ok: false,
      code: 'timeout',
    });
  });

  it("reports a part's own code and a staged size mismatch", async () => {
    const failing: ExtractorFilePart = {
      size: 3,
      open: async () => {
        throw new ExtractorPartError('staging_download_failed');
      },
    };
    const drain = fetchAnswering(() => new Response('x'));
    const wrap = vi.fn(async (u: string | URL | Request, i?: RequestInit) => {
      try {
        return await drain(u, i);
      } catch (cause) {
        throw new TypeError('fetch failed', { cause });
      }
    });
    expect(
      await extractHistory(req({ backup: failing }), {
        ...BASE,
        fetchImpl: wrap,
      })
    ).toEqual({ ok: false, code: 'staging_download_failed' });
    expect(
      await extractHistory(req({ backup: { ...part('12345'), size: 4 } }), {
        ...BASE,
        fetchImpl: wrap,
      })
    ).toEqual({ ok: false, code: 'staged_size_mismatch' });
  });

  it('never lets the key into a log, an outcome or an error', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    );
    const hostile = vi.fn(
      async (_u: string | URL | Request, init?: RequestInit) => {
        const body = init?.body as ReadableStream<Uint8Array>;
        const reader = body.getReader();
        let text = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += Buffer.from(value).toString('latin1');
        }
        throw new TypeError(`fetch failed: ${text}`, {
          cause: new Error(text),
        });
      }
    );
    const echo = fetchAnswering(
      () => new Response(JSON.stringify({ error: KEY }), { status: 400 })
    );
    const outcomes = [
      await extractHistory(req(), { ...BASE, fetchImpl: hostile }),
      await extractHistory(req(), { ...BASE, fetchImpl: echo }),
      await extractHistory(req({ key: KEY.slice(1) }), {
        ...BASE,
        fetchImpl: echo,
      }),
    ];
    for (const o of outcomes)
      expect(JSON.stringify(o)).not.toContain(KEY.slice(1));
    for (const spy of logs) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY.slice(1));
      spy.mockRestore();
    }
  });

  it("ends the call in flight when the caller's signal aborts", async () => {
    const ctl = new AbortController();
    let seen: AbortSignal | null | undefined;
    const fetchImpl = vi.fn(
      (_u: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          seen = init?.signal;
          seen?.addEventListener('abort', () => reject(seen?.reason));
        })
    );
    const out = extractHistory(req(), {
      ...BASE,
      fetchImpl,
      signal: ctl.signal,
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(seen?.aborted).toBe(false);
    ctl.abort(new Error('stopped'));
    expect(seen?.aborted).toBe(true);
    expect(await out).toEqual({ ok: false, code: 'unreachable' });
  });

  it('leaves no temp dir behind when the answer stream fails', async () => {
    const broken = fetchAnswering(() => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([1, 2]));
          c.error(new Error('reset'));
        },
      });
      return new Response(body, {
        headers: { 'content-type': 'application/zip' },
      });
    });
    const ours = () =>
      new Set(readdirSync(workDir).filter((d) => d.startsWith('wa-history-')));
    const before = ours();
    const out = await extractHistory(req(), {
      ...BASE,
      fetchImpl: broken,
    });
    expect(out).toEqual({ ok: false, code: 'bad_response' });
    expect([...ours()].filter((d) => !before.has(d))).toEqual([]);
  });
});

describe('disk space', () => {
  const zipAnswer = () =>
    fetchAnswering(
      () =>
        new Response('PK', {
          status: 200,
          headers: { 'content-type': 'application/zip' },
        })
    );

  it('bounds the answer by the staged media part plus an allowance, capped', () => {
    expect(extractorAnswerBound({})).toBe(EXTRACTOR_ANSWER_ALLOWANCE_BYTES);
    expect(extractorAnswerBound({ media: { ...part('x'), size: GiB } })).toBe(
      GiB + EXTRACTOR_ANSWER_ALLOWANCE_BYTES
    );
    expect(
      extractorAnswerBound({ media: { ...part('x'), size: 10 * GiB } })
    ).toBe(EXTRACTOR_RESPONSE_MAX_BYTES);
    expect(waHistoryDiskReserveBytes({})).toBe(
      WA_HISTORY_DISK_RESERVE_DEFAULT_BYTES
    );
    for (const bad of ['-1', 'abc', '1.5', '1e9'])
      expect(
        waHistoryDiskReserveBytes({ WA_HISTORY_DISK_RESERVE_BYTES: bad })
      ).toBe(WA_HISTORY_DISK_RESERVE_DEFAULT_BYTES);
    expect(
      waHistoryDiskReserveBytes({ WA_HISTORY_DISK_RESERVE_BYTES: '0' })
    ).toBe(0);
  });

  it('refuses with no_disk_space, before the sidecar, when free space is below the bound plus the reserve', async () => {
    const fetchImpl = zipAnswer();
    const media = { ...part('m'), size: GiB };
    // 1 GiB media + 768 MiB + 2 GiB reserve; one byte short.
    const need = GiB + EXTRACTOR_ANSWER_ALLOWANCE_BYTES + 2 * GiB;
    const short = vi.fn(async () => ({ bavail: need - 1, bsize: 1 }));
    expect(
      await extractHistory(req({ media }), {
        ...BASE,
        fetchImpl,
        statfsImpl: short,
      })
    ).toEqual({ ok: false, code: 'no_disk_space' });
    expect(short).toHaveBeenCalledWith(workDir);
    expect(fetchImpl).not.toHaveBeenCalled();
    // Exactly enough goes ahead to the sidecar (the fake part then fails
    // on its size, which is beside the point here).
    const out = await extractHistory(req({ media }), {
      ...BASE,
      fetchImpl,
      statfsImpl: async () => ({ bavail: need, bsize: 1 }),
    });
    expect(out).not.toEqual({ ok: false, code: 'no_disk_space' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a work directory that is missing, relative or a file, before the sidecar', async () => {
    const fetchImpl = zipAnswer();
    const file = join(workDir, 'plain-file');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, 'x');
    for (const dir of [join(workDir, 'missing'), 'relative/dir', file]) {
      vi.stubEnv('WA_HISTORY_WORK_DIR', dir);
      expect(await extractHistory(req(), { ...BASE, fetchImpl })).toEqual({
        ok: false,
        code: 'no_disk_space',
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('writes only under the work directory', async () => {
    const out = await extractHistory(req(), {
      ...BASE,
      fetchImpl: zipAnswer(),
    });
    expect(out.ok).toBe(true);
    if (out.ok) expect(dirname(out.dir)).toBe(workDir);
  });

  it('cuts off an answer longer than the estimate when it declares no valid size, and leaves no file', async () => {
    // Estimate = 1 KiB media part + 1 KiB allowance; the answer is 64 KiB,
    // far under EXTRACTOR_RESPONSE_MAX_BYTES.
    const answer = (length?: string) =>
      fetchAnswering(() => {
        const res = new Response(new Uint8Array(64 * 1024), {
          headers: {
            'content-type': 'application/zip',
            ...(length === undefined ? {} : { 'content-length': length }),
          },
        });
        expect(res.headers.get('content-length')).toBe(length ?? null);
        return res;
      });
    const media = part(Buffer.alloc(1024, 1), 256);
    for (const length of [
      undefined,
      '64k',
      '6.5e4',
      '-65536',
      '9'.repeat(20),
    ]) {
      const out = await extractHistory(req({ media }), {
        ...BASE,
        fetchImpl: answer(length),
        answerAllowanceBytes: 1024,
      });
      expect(out, length).toEqual({ ok: false, code: 'bad_response' });
      expect(readdirSync(workDir)).toEqual([]);
    }
    const fetchImpl = answer();
    // The same answer within the bound is kept.
    const ok = await extractHistory(req({ media }), {
      ...BASE,
      fetchImpl,
      answerAllowanceBytes: 64 * 1024,
    });
    expect(ok.ok).toBe(true);
  });

  /** A zip answer declaring `length`; `cancelled` once its body is cancelled. */
  function declaring(length: number, data = new Uint8Array(0)) {
    const state = { cancelled: false };
    const fetchImpl = fetchAnswering(() => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent) return c.close();
          sent = true;
          c.enqueue(data);
        },
        cancel() {
          state.cancelled = true;
        },
      });
      return new Response(body, {
        headers: {
          'content-type': 'application/zip',
          'content-length': String(length),
        },
      });
    });
    return { fetchImpl, state };
  }
  const media = () => part(Buffer.alloc(1024, 1), 256);

  it('stores the whole answer its declared size allows, though larger than the estimate', async () => {
    // Estimate 2 KiB; the sidecar stores media uncompressed, so 64 KiB.
    const data = new Uint8Array(64 * 1024).fill(7);
    const { fetchImpl } = declaring(data.byteLength, data);
    const out = await extractHistory(req({ media: media() }), {
      ...BASE,
      fetchImpl,
      answerAllowanceBytes: 1024,
    });
    expect(out.ok).toBe(true);
    if (out.ok) expect(readFileSync(out.zipPath)).toEqual(Buffer.from(data));
    // Past the declared size it is still cut off.
    const longer = declaring(1024, data);
    expect(
      await extractHistory(req({ media: media() }), {
        ...BASE,
        fetchImpl: longer.fetchImpl,
        answerAllowanceBytes: 1024 * 1024,
      })
    ).toEqual({ ok: false, code: 'bad_response' });
  });

  it('refuses with no_disk_space when the declared size plus the reserve does not fit, writing nothing', async () => {
    // 4 GiB free: the 2 KiB estimate + 2 GiB reserve fits, 3 GiB does not.
    const statfsImpl = vi.fn(volume(4 * GiB));
    const { fetchImpl, state } = declaring(3 * GiB);
    expect(
      await extractHistory(req({ media: media() }), {
        ...BASE,
        fetchImpl,
        statfsImpl,
        answerAllowanceBytes: 1024,
      })
    ).toEqual({ ok: false, code: 'no_disk_space' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(statfsImpl).toHaveBeenCalledTimes(2);
    expect(statfsImpl).toHaveBeenLastCalledWith(workDir);
    expect(state.cancelled).toBe(true);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('answers bad_response for a declared size above the maximum, writing nothing', async () => {
    const { fetchImpl, state } = declaring(EXTRACTOR_RESPONSE_MAX_BYTES + 1);
    expect(
      await extractHistory(req({ media: media() }), { ...BASE, fetchImpl })
    ).toEqual({ ok: false, code: 'bad_response' });
    expect(state.cancelled).toBe(true);
    expect(readdirSync(workDir)).toEqual([]);
  });
});

describe('sweepStaleWaHistoryTempDirs', () => {
  it('removes only old wa-history-* directories and never follows a symlink', async () => {
    const now = Date.now();
    const old = new Date(now - 7 * 60 * 60_000);
    const make = (name: string, when?: Date) => {
      const p = join(workDir, name);
      mkdirSync(p);
      mkdirSync(join(p, 'inner'));
      if (when) utimesSync(p, when, when);
      return p;
    };
    const stale = make('wa-history-old', old);
    const fresh = make('wa-history-new');
    const other = make('other-old', old);
    // Outside the work directory, reached only through a symlink.
    const outside = mkdtempSync(join(tmpdir(), 'wa-xt-outside-'));
    cleanup.push(outside);
    mkdirSync(join(outside, 'keep'));
    const link = join(workDir, 'wa-history-link');
    symlinkSync(outside, link);
    const { lutimes } = await import('node:fs/promises');
    await lutimes(link, old, old);

    expect(await sweepStaleWaHistoryTempDirs({ now })).toEqual({
      removed: 1,
      failed: 0,
    });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(join(outside, 'keep'))).toBe(true);
    expect(existsSync(link)).toBe(true);
  });

  it('reports a missing work directory as a failure instead of throwing', async () => {
    expect(
      await sweepStaleWaHistoryTempDirs({
        env: { WA_HISTORY_WORK_DIR: join(workDir, 'missing') },
      })
    ).toEqual({ removed: 0, failed: 1 });
  });

  it('runs at the start of every extraction', async () => {
    const p = join(workDir, 'wa-history-left-by-a-restart');
    mkdirSync(p);
    const old = new Date(Date.now() - 7 * 60 * 60_000);
    utimesSync(p, old, old);
    await extractHistory(req({ key: 'short' }), BASE); // refused: no sweep
    expect(existsSync(p)).toBe(true);
    await extractHistory(req(), {
      ...BASE,
      statfsImpl: volume(0),
      fetchImpl: vi.fn(),
    });
    expect(existsSync(p)).toBe(false);
  });
});
