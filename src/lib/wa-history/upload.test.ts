import { afterEach, describe, expect, it, vi } from 'vitest';

import { contentSecurityPolicy } from '@/lib/csp';

import {
  TUS_CHUNK_SIZE,
  TUS_MAX_RETRIES,
  TUS_MAX_TOKEN_REFRESHES,
  TusUploadError,
  XHR_TIMEOUT_MS,
  chunkRange,
  isRetryable,
  isTokenRejected,
  parseOffset,
  resumableUpload,
  retryDelay,
  shouldUploadResumably,
  signedUpload,
  signedUploadUrl,
  tusEndpoint,
  tusHeaders,
  tokenExpiresAt,
  tusMetadata,
  uploadUrlFor,
  xhrSend,
  type TusRequest,
  type TusResponse,
} from './upload';

const MIB = 1024 * 1024;
const ENDPOINT = 'https://db.example.com/storage/v1/upload/resumable/sign';
const AUTH = { token: 'signed.upload.token', apiKey: 'anon-key' };

function decodeMetadata(header: string): Record<string, string> {
  return Object.fromEntries(
    header.split(',').map((pair) => {
      const [k, v] = pair.split(' ');
      return [k, Buffer.from(v, 'base64').toString('utf8')];
    })
  );
}

describe('tusEndpoint', () => {
  it('hangs the signed TUS route off the public origin', () => {
    expect(tusEndpoint('https://db.example.com')).toBe(ENDPOINT);
    expect(tusEndpoint('https://db.example.com/')).toBe(ENDPOINT);
  });

  it('keeps a self-hosted path prefix', () => {
    expect(tusEndpoint('https://tunnel.example.com/supabase')).toBe(
      'https://tunnel.example.com/supabase/storage/v1/upload/resumable/sign'
    );
  });

  it('is an origin the CSP already allows in connect-src', () => {
    for (const supabaseUrl of [
      'https://tunnel.example.com/supabase',
      'http://localhost:54321',
    ]) {
      const origin = new URL(tusEndpoint(supabaseUrl)).origin;
      const connect = contentSecurityPolicy({ supabaseUrl })
        .split(';')
        .map((d) => d.trim())
        .find((d) => d.startsWith('connect-src '));
      expect(connect?.split(' ')).toContain(origin);
    }
  });
});

describe('shouldUploadResumably', () => {
  it('uses TUS from one full chunk up, the standard upload below', () => {
    expect(shouldUploadResumably(0)).toBe(false);
    expect(shouldUploadResumably(TUS_CHUNK_SIZE - 1)).toBe(false);
    expect(shouldUploadResumably(TUS_CHUNK_SIZE)).toBe(true);
    expect(shouldUploadResumably(4 * 1024 * MIB)).toBe(true);
  });
});

describe('chunkRange', () => {
  it('cuts exactly 6 MiB chunks except the last', () => {
    expect(TUS_CHUNK_SIZE).toBe(6 * MIB);
    const size = 4 * 1024 * MIB; // the media zip limit
    const lengths: number[] = [];
    for (let off = 0; off < size;) {
      const { start, end } = chunkRange(off, size);
      expect(start).toBe(off);
      lengths.push(end - start);
      off = end;
    }
    expect(lengths.slice(0, -1).every((n) => n === TUS_CHUNK_SIZE)).toBe(true);
    expect(lengths.at(-1)).toBe(size % TUS_CHUNK_SIZE || TUS_CHUNK_SIZE);
    expect(lengths.reduce((a, b) => a + b, 0)).toBe(size);
  });
});

describe('tusMetadata', () => {
  it('names the bucket, object and type, base64-encoded', () => {
    expect(
      decodeMetadata(
        tusMetadata('wa-history-staging', 'account-a/staging/i/backup', '')
      )
    ).toEqual({
      bucketName: 'wa-history-staging',
      objectName: 'account-a/staging/i/backup',
      contentType: 'application/octet-stream',
    });
  });
});

describe('tusHeaders', () => {
  it('carries exactly the TUS headers, the anon key and the upload token', () => {
    const create = tusHeaders(AUTH, {
      kind: 'create',
      length: 10,
      metadata: 'm',
    });
    expect(create).toEqual({
      'Tus-Resumable': '1.0.0',
      apikey: 'anon-key',
      'x-signature': 'signed.upload.token',
      'Upload-Length': '10',
      'Upload-Metadata': 'm',
    });
    expect(tusHeaders(AUTH, { kind: 'patch', offset: 6 })).toEqual({
      'Tus-Resumable': '1.0.0',
      apikey: 'anon-key',
      'x-signature': 'signed.upload.token',
      'Upload-Offset': '6',
      'Content-Type': 'application/offset+octet-stream',
    });
    expect(tusHeaders(AUTH, { kind: 'head' })).toEqual({
      'Tus-Resumable': '1.0.0',
      apikey: 'anon-key',
      'x-signature': 'signed.upload.token',
    });
  });

  it('takes nothing that could carry the backup key', () => {
    // Extra fields on the auth object are dropped, not forwarded.
    const leaky = { ...AUTH, key: 'a'.repeat(64) } as typeof AUTH;
    const all = [
      tusHeaders(leaky, { kind: 'create', length: 1, metadata: 'm' }),
      tusHeaders(leaky, { kind: 'patch', offset: 0 }),
      tusHeaders(leaky, { kind: 'head' }),
    ];
    for (const h of all) {
      expect(Object.values(h).join('\n')).not.toContain('a'.repeat(64));
      expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain(
        'authorization'
      );
    }
  });
});

describe('uploadUrlFor', () => {
  it('pins the upload URL to our endpoint whatever host Location names', () => {
    expect(
      uploadUrlFor(
        ENDPOINT,
        'http://storage:5000/upload/resumable/sign/d2EtaGlzdG9yeQ'
      )
    ).toBe(`${ENDPOINT}/d2EtaGlzdG9yeQ`);
    expect(uploadUrlFor(ENDPOINT, `${ENDPOINT}/abc_-1/?x=1`)).toBe(
      `${ENDPOINT}/abc_-1`
    );
  });

  it('refuses a missing or odd Location', () => {
    expect(uploadUrlFor(ENDPOINT, null)).toBeNull();
    expect(uploadUrlFor(ENDPOINT, '')).toBeNull();
    expect(uploadUrlFor(ENDPOINT, 'https://x/a%2F..')).toBeNull();
  });
});

describe('parseOffset', () => {
  it('reads a non-negative integer only', () => {
    expect(parseOffset('0')).toBe(0);
    expect(parseOffset('6291456')).toBe(6291456);
    expect(parseOffset(null)).toBeNull();
    expect(parseOffset('-1')).toBeNull();
    expect(parseOffset('1e3')).toBeNull();
  });
});

describe('retry policy', () => {
  it('retries transient failures only', () => {
    for (const s of [0, 409, 423, 429, 500, 502, 503, 504]) {
      expect(isRetryable(s)).toBe(true);
    }
    for (const s of [400, 401, 403, 404, 410, 413]) {
      expect(isRetryable(s)).toBe(false);
    }
  });

  it('backs off exponentially to 30s, then gives up', () => {
    const delays = Array.from({ length: TUS_MAX_RETRIES + 1 }, (_, i) =>
      retryDelay(i)
    );
    expect(delays).toEqual([
      1000,
      2000,
      4000,
      8000,
      16000,
      30000,
      30000,
      30000,
      null,
    ]);
  });
});

// An in-memory TUS server; `fault` may answer a request instead.
function fakeServer(
  fault?: (req: TusRequest, n: number) => TusResponse | null
) {
  let held = 0;
  let length = -1;
  const requests: TusRequest[] = [];
  const res = (
    status: number,
    h: Record<string, string> = {}
  ): TusResponse => ({
    status,
    header: (name) => h[name] ?? null,
  });
  const send = async (req: TusRequest): Promise<TusResponse> => {
    requests.push(req);
    const injected = fault?.(req, requests.length);
    if (injected) return injected;
    switch (req.method) {
      case 'POST':
        length = Number(req.headers['Upload-Length']);
        return res(201, {
          Location: 'http://storage:5000/upload/resumable/sign/dXBsb2Fk',
        });
      case 'HEAD':
        return res(200, { 'Upload-Offset': String(held) });
      case 'PATCH': {
        if (Number(req.headers['Upload-Offset']) !== held) return res(409);
        const n = req.body?.size ?? 0;
        req.onUploadProgress?.(n / 2);
        req.onUploadProgress?.(n);
        held += n;
        if (held > length) return res(400);
        return res(204, { 'Upload-Offset': String(held) });
      }
      case 'PUT':
        // Not a TUS method: the TUS loop never sends one.
        return res(405);
    }
  };
  return { send, requests, held: () => held };
}

const noSleep = async () => {};
const fileOf = (size: number) => new Blob([new Uint8Array(size)]);

describe('resumableUpload', () => {
  const size = 2 * TUS_CHUNK_SIZE + 123;

  it('creates once, then PATCHes 6 MiB chunks to our own origin', async () => {
    const server = fakeServer();
    const progress: number[] = [];
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'wa-history-staging',
      path: 'account-a/staging/i/media',
      file: fileOf(size),
      auth: AUTH,
      send: server.send,
      sleep: noSleep,
      onProgress: (n) => progress.push(n),
    });
    expect(server.held()).toBe(size);
    expect(server.requests.map((r) => r.method)).toEqual([
      'POST',
      'PATCH',
      'PATCH',
      'PATCH',
    ]);
    const patches = server.requests.filter((r) => r.method === 'PATCH');
    expect(patches.map((r) => r.body?.size)).toEqual([
      TUS_CHUNK_SIZE,
      TUS_CHUNK_SIZE,
      123,
    ]);
    for (const r of server.requests) {
      expect(r.url.startsWith(ENDPOINT)).toBe(true);
      expect(r.headers['x-signature']).toBe(AUTH.token);
    }
    expect(
      decodeMetadata(server.requests[0].headers['Upload-Metadata'])
    ).toEqual({
      bucketName: 'wa-history-staging',
      objectName: 'account-a/staging/i/media',
      contentType: 'application/octet-stream',
    });
    // Per-byte progress, never backwards, ending at the file size.
    expect(progress.length).toBeGreaterThan(3);
    expect(progress.every((n, i) => i === 0 || n >= progress[i - 1])).toBe(
      true
    );
    expect(progress.at(-1)).toBe(size);
  });

  it('after a dropped connection asks the server for its offset and resumes', async () => {
    const server = fakeServer();
    let patches = 0;
    // The second chunk reaches the server but its answer is lost.
    const send = async (req: TusRequest): Promise<TusResponse> => {
      const r = await server.send(req);
      if (req.method === 'PATCH' && ++patches === 2) {
        return { status: 0, header: () => null };
      }
      return r;
    };
    const sleeps: number[] = [];
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: AUTH,
      send,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(server.held()).toBe(size);
    expect(server.requests.map((r) => r.method)).toEqual([
      'POST',
      'PATCH',
      'PATCH',
      'HEAD',
      'PATCH',
    ]);
    // The resumed PATCH starts where the server said, not where we were.
    expect(server.requests[4].headers['Upload-Offset']).toBe(
      String(2 * TUS_CHUNK_SIZE)
    );
    expect(sleeps).toEqual([1000]);
  });

  it('retries a 5xx and a 409 with backoff', async () => {
    const server = fakeServer((req, n) =>
      req.method === 'PATCH' && (n === 2 || n === 4)
        ? { status: n === 2 ? 503 : 409, header: () => null }
        : null
    );
    const sleeps: number[] = [];
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: AUTH,
      send: server.send,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(server.held()).toBe(size);
    // Two failures in a row on the first chunk: 1s, then 2s.
    expect(sleeps).toEqual([1000, 2000]);
  });

  it('does not retry a refused token', async () => {
    const server = fakeServer((req) =>
      req.method === 'PATCH' ? { status: 400, header: () => null } : null
    );
    await expect(
      resumableUpload({
        endpoint: ENDPOINT,
        bucket: 'b',
        path: 'p',
        file: fileOf(size),
        auth: AUTH,
        send: server.send,
        sleep: noSleep,
      })
    ).rejects.toEqual(new TusUploadError(400));
    expect(server.requests.map((r) => r.method)).toEqual(['POST', 'PATCH']);
  });

  it('gives up after the retry budget', async () => {
    const server = fakeServer((req) =>
      req.method === 'PATCH' ? { status: 0, header: () => null } : null
    );
    await expect(
      resumableUpload({
        endpoint: ENDPOINT,
        bucket: 'b',
        path: 'p',
        file: fileOf(size),
        auth: AUTH,
        send: server.send,
        sleep: noSleep,
      })
    ).rejects.toBeInstanceOf(TusUploadError);
    expect(server.requests.filter((r) => r.method === 'PATCH')).toHaveLength(
      TUS_MAX_RETRIES + 1
    );
  });

  it('retries the create step and fails on a Location it cannot use', async () => {
    let posts = 0;
    const server = fakeServer((req) => {
      if (req.method !== 'POST') return null;
      posts += 1;
      if (posts === 1) return { status: 502, header: () => null };
      return { status: 201, header: () => null };
    });
    await expect(
      resumableUpload({
        endpoint: ENDPOINT,
        bucket: 'b',
        path: 'p',
        file: fileOf(size),
        auth: AUTH,
        send: server.send,
        sleep: noSleep,
      })
    ).rejects.toEqual(new TusUploadError(201));
    expect(posts).toBe(2);
  });

  it('stops when aborted', async () => {
    const ac = new AbortController();
    const server = fakeServer((req) => {
      if (req.method === 'PATCH') ac.abort();
      return null;
    });
    await expect(
      resumableUpload({
        endpoint: ENDPOINT,
        bucket: 'b',
        path: 'p',
        file: fileOf(size),
        auth: AUTH,
        send: server.send,
        sleep: noSleep,
        signal: ac.signal,
      })
    ).rejects.toThrow();
    expect(server.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
  });
});

describe('xhrSend', () => {
  /** A fake XHR: the first PATCH never answers (it ends only by timing
   *  out, and only if a timeout is set); everything else answers at once. */
  function fakeXhrClass() {
    const seen: { method: string; timeout: number }[] = [];
    let patches = 0;
    class FakeXhr {
      method = '';
      timeout = 0;
      status = 0;
      headers: Record<string, string> = {};
      upload: { onprogress: ((e: { loaded: number }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open(method: string) {
        this.method = method;
      }
      setRequestHeader() {}
      getResponseHeader(name: string) {
        return this.headers[name.toLowerCase()] ?? null;
      }
      abort() {
        this.onabort?.();
      }
      send(body: Blob | null) {
        seen.push({ method: this.method, timeout: this.timeout });
        if (this.method === 'PATCH' && ++patches === 1) {
          if (this.timeout > 0) setTimeout(() => this.ontimeout?.(), 0);
          return;
        }
        setTimeout(() => {
          if (this.method === 'POST') {
            this.status = 201;
            this.headers.location = `${ENDPOINT}/upload-1`;
          } else if (this.method === 'HEAD') {
            this.status = 200;
            this.headers['upload-offset'] = '0';
          } else {
            this.status = 204;
            this.headers['upload-offset'] = String(body?.size ?? 0);
          }
          this.onload?.();
        }, 0);
      }
    }
    return { FakeXhr, seen };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('times a stalled request out after 2 min, then resyncs and finishes', async () => {
    const { FakeXhr, seen } = fakeXhrClass();
    vi.stubGlobal('XMLHttpRequest', FakeXhr);

    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: new Blob([new Uint8Array(10)]),
      auth: AUTH,
      send: xhrSend,
      sleep: async () => {},
    });

    expect(seen).toEqual([
      { method: 'POST', timeout: 120_000 },
      { method: 'PATCH', timeout: 120_000 },
      { method: 'HEAD', timeout: 120_000 },
      { method: 'PATCH', timeout: 120_000 },
    ]);
  }, 2000);
});

describe('signedUpload', () => {
  const URL_ = signedUploadUrl(
    'https://db.example.com/',
    'wa-history-staging',
    'account-a/staging/i/backup',
    'signed.upload.token'
  );

  afterEach(() => {
    vi.useRealTimers();
  });

  it('PUTs to the signed upload route with the token and the anon key only', async () => {
    expect(URL_).toBe(
      'https://db.example.com/storage/v1/object/upload/sign/wa-history-staging/account-a/staging/i/backup?token=signed.upload.token'
    );
    const seen: TusRequest[] = [];
    const file = new Blob([new Uint8Array(10)]);
    await signedUpload({
      url: URL_,
      apiKey: 'anon-key',
      file,
      send: async (req) => {
        seen.push(req);
        return { status: 200, header: () => null };
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('PUT');
    expect(seen[0].body).toBe(file);
    expect(seen[0].headers.apikey).toBe('anon-key');
    expect(seen[0].headers['x-upsert']).toBe('false');
    expect(seen[0].headers['cache-control']).toBe('max-age=3600');
    // A Blob with no type falls back to a generic binary type.
    expect(seen[0].headers['Content-Type']).toBe('application/octet-stream');
    expect(Object.keys(seen[0].headers).sort()).toEqual([
      'Content-Type',
      'apikey',
      'cache-control',
      'x-upsert',
    ]);
  });

  it('fails a refused request like a resumable one', async () => {
    const err = await signedUpload({
      url: URL_,
      apiKey: 'k',
      file: new Blob(['x']),
      send: async () => ({ status: 400, header: () => null }),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TusUploadError);
    expect((err as TusUploadError).status).toBe(400);
  });

  /** A transport whose request never answers: it ends only when aborted. */
  function stalledSend() {
    const signals: AbortSignal[] = [];
    const send = (req: TusRequest) =>
      new Promise<TusResponse>((_, reject) => {
        signals.push(req.signal!);
        req.signal?.addEventListener('abort', () => reject(req.signal?.reason));
      });
    return { send, signals };
  }

  it('aborts a stalled request at XHR_TIMEOUT_MS and fails with status 0', async () => {
    vi.useFakeTimers();
    const { send, signals } = stalledSend();
    let settled: unknown = 'pending';
    const run = signedUpload({
      url: URL_,
      apiKey: 'k',
      file: new Blob(['x']),
      send,
    }).catch((e: unknown) => (settled = e));

    await vi.advanceTimersByTimeAsync(XHR_TIMEOUT_MS - 1);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(signals[0].aborted).toBe(true);
    expect(settled).toBeInstanceOf(TusUploadError);
    expect((settled as TusUploadError).status).toBe(0);
  });

  it("stops on the caller's abort, with its reason", async () => {
    const { send, signals } = stalledSend();
    const caller = new AbortController();
    const run = signedUpload({
      url: URL_,
      apiKey: 'k',
      file: new Blob(['x']),
      send,
      signal: caller.signal,
    }).catch((e: unknown) => e);
    caller.abort(new Error('cancelled by the person'));
    const err = await run;
    expect(signals[0].aborted).toBe(true);
    expect(err).not.toBeInstanceOf(TusUploadError);
    expect((err as Error).message).toBe('cancelled by the person');
  });
});

describe('upload token renewal', () => {
  const size = 3 * TUS_CHUNK_SIZE;
  const NOW = 1_800_000_000_000;
  const jwt = (expMs: number, tag = '') =>
    `h.${Buffer.from(JSON.stringify({ exp: expMs / 1000, tag })).toString('base64url')}.s`;
  const expired = (status: number, text = ''): TusResponse => ({
    status,
    header: () => null,
    body: () => text,
  });

  it('reads a refused token from the status and the message', () => {
    expect(isTokenRejected(expired(401))).toBe(true);
    expect(isTokenRejected(expired(403))).toBe(true);
    expect(isTokenRejected(expired(400, '{"message":"jwt expired"}'))).toBe(
      true
    );
    expect(isTokenRejected(expired(400, 'invalid signature'))).toBe(true);
    // storage-api v1.68.10's own answers, read off a running server.
    expect(
      isTokenRejected(
        expired(400, '{"message":"\\"exp\\" claim timestamp check failed"}')
      )
    ).toBe(true);
    expect(isTokenRejected(expired(400, 'Invalid signature'))).toBe(true);
    expect(
      isTokenRejected(expired(400, 'JWS Protected Header is invalid'))
    ).toBe(true);
    expect(isTokenRejected(expired(400, 'Upload-Length too large'))).toBe(
      false
    );
    expect(isTokenRejected({ status: 400, header: () => null })).toBe(false);
    expect(isTokenRejected(expired(404))).toBe(false);
  });

  it('reads exp without verifying, and nothing from a token without one', () => {
    expect(tokenExpiresAt(jwt(NOW))).toBe(NOW);
    expect(tokenExpiresAt('opaque')).toBeNull();
    expect(tokenExpiresAt('a.!!!.c')).toBeNull();
    expect(
      tokenExpiresAt(`h.${Buffer.from('{}').toString('base64url')}.s`)
    ).toBeNull();
  });

  // The server refuses the first token from the second PATCH on.
  function expiringServer(status = 400, text = '{"message":"jwt expired"}') {
    let patches = 0;
    return fakeServer((req) => {
      if (req.headers['x-signature'] !== 'first') return null;
      if (req.method === 'PATCH' && ++patches >= 2)
        return expired(status, text);
      if (req.method === 'HEAD' && patches >= 2) return expired(status, text);
      return null;
    });
  }

  it("renews on storage-api's real expired-token answer", async () => {
    const server = expiringServer(
      400,
      '{"statusCode":"400","error":"Bad Request","message":"\\"exp\\" claim timestamp check failed"}'
    );
    const refreshToken = vi.fn(async () => 'second');
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: { ...AUTH, token: 'first' },
      send: server.send,
      sleep: noSleep,
      refreshToken,
    });
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(server.held()).toBe(size);
  });

  it('renews a token the server refuses, re-reads the offset and finishes', async () => {
    const server = expiringServer();
    const refreshToken = vi.fn(async () => 'second');
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: { ...AUTH, token: 'first' },
      send: server.send,
      sleep: noSleep,
      refreshToken,
    });
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(server.held()).toBe(size);
    expect(
      server.requests.map((r) => [r.method, r.headers['x-signature']])
    ).toEqual([
      ['POST', 'first'],
      ['PATCH', 'first'],
      ['PATCH', 'first'],
      ['HEAD', 'second'],
      ['PATCH', 'second'],
      ['PATCH', 'second'],
    ]);
    for (const r of server.requests)
      expect(r.url.startsWith(ENDPOINT)).toBe(true);
  });

  it.each([401, 403])('renews on a %s too', async (status) => {
    const server = expiringServer(status, '');
    const refreshToken = vi.fn(async () => 'second');
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: { ...AUTH, token: 'first' },
      send: server.send,
      sleep: noSleep,
      refreshToken,
    });
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(server.held()).toBe(size);
  });

  it('renews ahead when the token has under 5 minutes left', async () => {
    let now = NOW;
    const near = jwt(NOW + 10 * 60_000, 'near');
    const fresh = jwt(NOW + 2 * 3600_000, 'fresh');
    const server = fakeServer((req) => {
      // Time passes with each chunk: 3 minutes a PATCH.
      if (req.method === 'PATCH') now += 3 * 60_000;
      return null;
    });
    const refreshToken = vi.fn(async () => fresh);
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: { ...AUTH, token: near },
      send: server.send,
      sleep: noSleep,
      refreshToken,
      now: () => now,
    });
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(server.requests.map((r) => r.headers['x-signature'])).toEqual([
      near,
      near,
      near,
      fresh,
    ]);
    expect(server.held()).toBe(size);
  });

  it('fails once the renewals run out', async () => {
    const server = fakeServer((req) =>
      req.method === 'PATCH' ? expired(403) : null
    );
    let n = 0;
    const refreshToken = vi.fn(async () => `t${++n}`);
    await expect(
      resumableUpload({
        endpoint: ENDPOINT,
        bucket: 'b',
        path: 'p',
        file: fileOf(size),
        auth: AUTH,
        send: server.send,
        sleep: noSleep,
        refreshToken,
      })
    ).rejects.toEqual(new TusUploadError(403));
    expect(refreshToken).toHaveBeenCalledTimes(TUS_MAX_TOKEN_REFRESHES);
  });

  it('fails cleanly when the renewal fails', async () => {
    const server = expiringServer(401, '');
    const refreshToken = vi.fn(async () => {
      throw new Error('route said 409');
    });
    await expect(
      resumableUpload({
        endpoint: ENDPOINT,
        bucket: 'b',
        path: 'p',
        file: fileOf(size),
        auth: { ...AUTH, token: 'first' },
        send: server.send,
        sleep: noSleep,
        refreshToken,
      })
    ).rejects.toEqual(new TusUploadError(401));
    expect(refreshToken).toHaveBeenCalledTimes(1);
    // Nothing more is sent after the refusal.
    expect(server.requests.map((r) => r.method)).toEqual([
      'POST',
      'PATCH',
      'PATCH',
    ]);
  });

  it('renews ahead before the HEAD of a resync', async () => {
    let now = NOW;
    const near = jwt(NOW + 10 * 60_000, 'near');
    const fresh = jwt(NOW + 2 * 3600_000, 'fresh');
    let patches = 0;
    const server = fakeServer((req) => {
      if (req.method !== 'PATCH') return null;
      // 3 minutes a PATCH: the second leaves under 5 minutes, and its
      // 409 sends the upload to HEAD before any further PATCH.
      now += 3 * 60_000;
      return ++patches === 2 ? expired(409) : null;
    });
    const refreshToken = vi.fn(async () => fresh);
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: { ...AUTH, token: near },
      send: server.send,
      sleep: noSleep,
      refreshToken,
      now: () => now,
    });
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(
      server.requests.map((r) => [r.method, r.headers['x-signature']])
    ).toEqual([
      ['POST', near],
      ['PATCH', near],
      ['PATCH', near],
      ['HEAD', fresh],
      ['PATCH', fresh],
      ['PATCH', fresh],
    ]);
    expect(server.held()).toBe(size);
  });

  it('renews once on a HEAD 400 with no body, then asks again', async () => {
    let patches = 0;
    const server = fakeServer((req) => {
      if (req.method === 'PATCH' && ++patches === 2) return expired(409);
      // A HEAD answer has no body to say the 400 is about the token.
      if (req.method === 'HEAD' && req.headers['x-signature'] === 'first')
        return { status: 400, header: () => null };
      return null;
    });
    const refreshToken = vi.fn(async () => 'second');
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: { ...AUTH, token: 'first' },
      send: server.send,
      sleep: noSleep,
      refreshToken,
    });
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(
      server.requests.map((r) => [r.method, r.headers['x-signature']])
    ).toEqual([
      ['POST', 'first'],
      ['PATCH', 'first'],
      ['PATCH', 'first'],
      ['HEAD', 'first'],
      ['HEAD', 'second'],
      ['PATCH', 'second'],
      ['PATCH', 'second'],
    ]);
    expect(server.held()).toBe(size);
  });

  it('calls the token route as a heartbeat after 60 minutes, outside the renewal cap', async () => {
    let now = NOW;
    // The first three tokens are refused: every renewal is spent.
    const refused = new Set(['first', 't1', 't2']);
    const server = fakeServer((req) => {
      if (req.method !== 'PATCH') return null;
      if (refused.has(req.headers['x-signature'])) return expired(403);
      now += 40 * 60_000;
      return null;
    });
    let n = 0;
    const refreshToken = vi.fn(async () => `t${++n}`);
    await resumableUpload({
      endpoint: ENDPOINT,
      bucket: 'b',
      path: 'p',
      file: fileOf(size),
      auth: { ...AUTH, token: 'first' },
      send: server.send,
      sleep: noSleep,
      refreshToken,
      now: () => now,
    });
    expect(refreshToken).toHaveBeenCalledTimes(TUS_MAX_TOKEN_REFRESHES + 1);
    const accepted = server.requests.filter(
      (r) => r.method === 'PATCH' && !refused.has(r.headers['x-signature'])
    );
    // 80 minutes after the third renewal, the last chunk goes on the
    // heartbeat's token.
    expect(accepted.map((r) => r.headers['x-signature'])).toEqual([
      't3',
      't3',
      't4',
    ]);
    expect(server.held()).toBe(size);
  });
});
