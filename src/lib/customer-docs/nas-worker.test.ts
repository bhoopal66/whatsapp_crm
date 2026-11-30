import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  mkdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Run } from '@/lib/customer-docs/doc-text';
import { BodyTooLargeError } from '@/lib/media/capped-body';
import { UnsafeUrlError } from '@/lib/webhooks/ssrf';

import {
  BATCH_SIZE,
  type ClaimedDoc,
  type WorkerConfig,
  DETECT_BATCH_BUDGET_MS,
  detectDocument,
  fileNameFor,
  type FsOps,
  isSafeExternalUrl,
  loadConfig,
  makeAccountOf,
  makeDownload,
  makeStorageDownload,
  nodeFs,
  OCR_FALLBACK,
  parseMountPoints,
  processBatch,
  resolveMediaUrl,
  runWorker,
  makeRpc,
  sanitizeBase,
} from './nas-worker';

// A claim token as PostgREST returns it: microseconds a Date would drop.
const CLAIMED_AT = '2026-11-10T07:53:16.925123+00:00';
const ACCOUNT = '0a1b2c3d-1111-4222-8333-444455556666';
const OTHER_ACCOUNT = 'ffffffff-1111-4222-8333-444455556666';
const DOC = '11111111-2222-3333-4444-555555555555';

describe('detectDocument', () => {
  it('OCRs a scanned PDF once when its short text layer finds no type', async () => {
    const calls: string[] = [];
    const run: Run = async (cmd) => {
      calls.push(cmd);
      if (cmd === 'pdftotext')
        return { ok: true, stdout: new TextEncoder().encode('Page 1 of') };
      if (cmd === 'pdftoppm') return { ok: true, stdout: new Uint8Array(8) };
      return { ok: true, stdout: new TextEncoder().encode(' \n') };
    };
    const pdf = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n');
    expect(await detectDocument(pdf, 'eng', { run })).toBeNull();
    // The scan's own OCR (blank), then the one fallback pass; never the
    // same settings twice.
    expect(calls.filter((c) => c === 'tesseract')).toHaveLength(2);
  });

  const MRZ = [
    'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
    'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
  ].join('\n');
  const png = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
    0x44, 0x52, 0, 0, 3, 0x20, 0, 0, 2, 0x58, 8, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const enc = new TextEncoder();

  /** A fake Run whose tesseract answer depends on the language list. */
  const tessRun = (answer: (args: readonly string[]) => string) => {
    const tess: (readonly string[])[] = [];
    const run: Run = async (cmd, args) => {
      if (cmd === 'tesseract') {
        tess.push(args);
        return { ok: true, stdout: enc.encode(answer(args)) };
      }
      return { ok: true, stdout: new Uint8Array(8) };
    };
    return { run, tess };
  };

  it('reads an ICAO passport by the English fallback when eng+ara gave nothing', async () => {
    const { run, tess } = tessRun((args) =>
      args.includes('--psm') ? MRZ : ' \n'
    );
    expect(await detectDocument(png, 'eng+ara', { run })).toMatchObject({
      type: 'passport',
    });
    expect(tess).toEqual([
      ['stdin', 'stdout', '-l', 'eng+ara'],
      ['stdin', 'stdout', '-l', 'eng', '--psm', '1'],
    ]);
    expect(OCR_FALLBACK).toEqual({ ocrLangs: 'eng', psm: 1 });
  });

  it('never runs the fallback when the first pass found a type', async () => {
    const { run, tess } = tessRun(() => MRZ);
    expect(await detectDocument(png, 'eng+ara', { run })).not.toBeNull();
    expect(tess).toHaveLength(1);
  });

  it('runs at most 3 tesseract passes on a PDF with an unreadable text layer', async () => {
    const layer = 'lorem ipsum dolor sit amet '.repeat(5);
    const tess: (readonly string[])[] = [];
    const run: Run = async (cmd, args) => {
      if (cmd === 'tesseract') {
        tess.push(args);
        return { ok: true, stdout: enc.encode('nothing useful here') };
      }
      return {
        ok: true,
        stdout: cmd === 'pdftotext' ? enc.encode(layer) : new Uint8Array(8),
      };
    };
    const pdf = enc.encode('%PDF-1.7\n1 0 obj\n');
    expect(await detectDocument(pdf, 'eng+ara', { run })).toBeNull();
    expect(tess).toHaveLength(2);
    expect(tess[1]).toEqual(['stdin', 'stdout', '-l', 'eng', '--psm', '1']);
  });

  it('never runs tesseract on a zip', async () => {
    const calls: string[] = [];
    const run: Run = async (cmd) => {
      calls.push(cmd);
      return { ok: true, stdout: new Uint8Array(8) };
    };
    const zip = new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0, 0]);
    expect(await detectDocument(zip, 'eng+ara', { run })).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('makeDownload', () => {
  const base = 'http://127.0.0.1:8000';
  type Call = { url: string; init?: RequestInit };

  const fetcher = (answer: (url: string, n: number) => Response) => {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return answer(url, calls.length);
    };
    return { calls, fetchImpl };
  };
  const never = async (): Promise<never> => {
    throw new Error('must not be called');
  };
  /** A download of an external link: our own Supabase is not called. */
  const external = (
    externalFetch: (url: string, init?: RequestInit) => Promise<Response>,
    maxBytes?: number
  ) =>
    makeDownload({
      baseUrl: base,
      serviceKey: 'svc-key',
      fetchImpl: never,
      externalFetch,
      maxBytes,
    });
  const own = (name = 'inbound/a.pdf', account = ACCOUNT) =>
    `https://old-tunnel.trycloudflare.com/supabase/storage/v1/object/public/chat-media/account-${account}/${name}`;
  const redirect = (location: string) =>
    new Response(null, { status: 302, headers: { location } });

  it('refuses a private-bucket storage path without fetching it', async () => {
    const { calls, fetchImpl } = fetcher(() => new Response('x'));
    const download = makeDownload({
      baseUrl: base,
      serviceKey: 'svc-key',
      accountOf: async () => ACCOUNT,
      fetchImpl,
      externalFetch: fetchImpl,
    });
    for (const path of [
      '/storage/v1/object/authenticated/chat-media/a.pdf',
      '/storage/v1/object/sign/case-files/a.pdf?token=t',
      '/storage/v1/object/public/other-bucket/a.pdf',
      '/supabase/storage/v1/object/call-recordings/a.mp3',
      // Ours by name, but not a chat's media or not in an account's folder.
      `/storage/v1/object/public/flow-media/account-${ACCOUNT}/a.pdf`,
      `/storage/v1/object/public/chat-media/x.pdf`,
      `/storage/v1/object/public/chat-media/account-${ACCOUNT}/%2e%2e/a.pdf`,
      `/storage/v1/object/public/chat-media/account-${ACCOUNT}/a.pdf?x=1`,
    ]) {
      expect(await download(`https://tunnel.example.com${path}`, DOC)).toEqual({
        ok: false,
        outcome: 'failed',
        error: 'unsupported media URL',
      });
    }
    expect(calls).toEqual([]);
  });

  it("reads the row's own object from the internal base with the service key", async () => {
    const { calls, fetchImpl } = fetcher((_url, n) =>
      n === 1
        ? new Response(JSON.stringify([{ account_id: ACCOUNT }]))
        : new Response('PDF')
    );
    const download = makeDownload({
      baseUrl: `${base}/`,
      serviceKey: 'svc-key',
      fetchImpl,
      externalFetch: never,
    });
    const got = await download(own('inbound/a%20b%23.pdf'), DOC);
    expect(got.ok && new TextDecoder().decode(got.bytes)).toBe('PDF');
    expect(calls.map((c) => c.url)).toEqual([
      `${base}/rest/v1/customer_documents?select=account_id&id=eq.${DOC}`,
      `${base}/storage/v1/object/authenticated/chat-media/account-${ACCOUNT}/inbound/a%20b%23.pdf`,
    ]);
    for (const call of calls) {
      const headers = new Headers(call.init?.headers);
      expect(headers.get('apikey')).toBe('svc-key');
      expect(headers.get('authorization')).toBe('Bearer svc-key');
      expect(call.init?.redirect).toBe('manual');
    }
    expect(new Headers(calls[1].init?.headers).get('accept-encoding')).toBe(
      'identity'
    );
  });

  it.each([
    ['another account', async () => OTHER_ACCOUNT],
    ['no such row', async () => null],
  ])('reads nothing for %s', async (_label, accountOf) => {
    const { calls, fetchImpl } = fetcher(() => new Response('SECRET'));
    const download = makeDownload({
      baseUrl: base,
      serviceKey: 'svc-key',
      accountOf,
      fetchImpl,
      externalFetch: fetchImpl,
    });
    expect(await download(own(), DOC)).toEqual({
      ok: false,
      outcome: 'failed',
      error: 'media of another account',
    });
    expect(calls).toEqual([]);
  });

  it('retries when the account cannot be read, without fetching the file', async () => {
    const answers: [Response, string][] = [
      [new Response('nope', { status: 503 }), 'account lookup: HTTP 503'],
      [
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example.com/' },
        }),
        'account lookup: HTTP 302',
      ],
      [new Response('{}'), 'account lookup: not a row list'],
    ];
    for (const [answer, error] of answers) {
      const { calls, fetchImpl } = fetcher(() => answer);
      const download = makeDownload({
        baseUrl: base,
        serviceKey: 'svc-key',
        fetchImpl,
        externalFetch: never,
      });
      expect(await download(own(), DOC)).toEqual({
        ok: false,
        outcome: 'retry',
        error,
      });
      expect(calls).toHaveLength(1);
    }
  });

  it('never asks for a row id that is not one', async () => {
    const { calls, fetchImpl } = fetcher(() => new Response('[]'));
    const accountOf = makeAccountOf({
      baseUrl: base,
      serviceKey: 'svc-key',
      fetchImpl,
    });
    expect(await accountOf('x&account_id=neq.1')).toBeNull();
    expect(await accountOf('')).toBeNull();
    expect(calls).toEqual([]);
    expect(await accountOf(DOC)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('refuses a Storage redirect of an own object', async () => {
    const { calls, fetchImpl } = fetcher(() =>
      redirect('https://elsewhere.example.com/a.pdf')
    );
    const download = makeDownload({
      baseUrl: base,
      serviceKey: 'svc-key',
      accountOf: async () => ACCOUNT,
      fetchImpl,
      externalFetch: never,
    });
    expect(await download(own(), DOC)).toEqual({
      ok: false,
      outcome: 'failed',
      error: 'storage redirect refused',
    });
    expect(calls).toHaveLength(1);
  });

  it('refuses a redirect to http, a private address or a 4th hop', async () => {
    for (const target of [
      'http://cdn.example.net/a.pdf',
      'https://127.0.0.1/a.pdf',
      'https://10.0.0.5/a.pdf',
      'https://[::1]/a.pdf',
      'https://[fd12::1]/a.pdf',
      'https://169.254.169.254/latest',
      'https://localhost/a.pdf',
      'https://nas.local/a.pdf',
      'https://db.internal/a.pdf',
    ]) {
      const { calls, fetchImpl } = fetcher((_url, n) =>
        n === 1 ? redirect(target) : new Response('SECRET')
      );
      const download = external(fetchImpl);
      expect(await download('https://gate.example.com/media/1', DOC)).toEqual({
        ok: false,
        outcome: 'failed',
        error: 'unsupported media URL',
      });
      expect(calls).toHaveLength(1);
    }

    const { calls, fetchImpl } = fetcher((_url, n) =>
      redirect(`https://hop${n}.example.com/a.pdf`)
    );
    const download = external(fetchImpl);
    expect(
      await download('https://gate.example.com/media/1', DOC)
    ).toMatchObject({
      ok: false,
      error: 'unsupported media URL',
    });
    // Three redirects followed; the fourth is refused, not fetched.
    expect(calls.map((c) => c.url)).toEqual([
      'https://gate.example.com/media/1',
      'https://hop1.example.com/a.pdf',
      'https://hop2.example.com/a.pdf',
      'https://hop3.example.com/a.pdf',
    ]);
  });

  it('follows a redirect to another public https host', async () => {
    const { calls, fetchImpl } = fetcher((_url, n) =>
      n === 1
        ? redirect('https://cdn.example.net/f/a.pdf')
        : new Response('PDF')
    );
    const download = external(fetchImpl);
    const got = await download('https://gate.example.com/media/1', DOC);
    expect(got.ok && new TextDecoder().decode(got.bytes)).toBe('PDF');
    expect(calls.map((c) => c.url)).toEqual([
      'https://gate.example.com/media/1',
      'https://cdn.example.net/f/a.pdf',
    ]);
    expect(
      calls.every((c) => !new Headers(c.init?.headers).has('apikey'))
    ).toBe(true);
  });

  it('refuses an internal-looking first URL', async () => {
    const { calls, fetchImpl } = fetcher(() => new Response('x'));
    const download = external(fetchImpl);
    expect(await download('https://192.168.1.10/a.pdf', DOC)).toMatchObject({
      ok: false,
      error: 'unsupported media URL',
    });
    expect(calls).toEqual([]);
  });

  it('answers for a refused address, a cut-off body and a failed connection', async () => {
    const failing = (e: unknown) =>
      external(async () => {
        throw e;
      })('https://gate.example.com/media/1', DOC);
    expect(await failing(new UnsafeUrlError('Refusing'))).toEqual({
      ok: false,
      outcome: 'failed',
      error: 'unsupported media URL',
    });
    expect(await failing(new BodyTooLargeError(11, 10))).toEqual({
      ok: false,
      outcome: 'failed',
      error: 'too large',
    });
    // As safeFetch reports a connection error, then as fetch does.
    for (const e of [
      Object.assign(new Error('x'), { code: 'ECONNRESET' }),
      Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNRESET' },
      }),
    ]) {
      expect(await failing(e)).toEqual({
        ok: false,
        outcome: 'retry',
        error: 'download failed (ECONNRESET)',
      });
    }
    // While the body is being read.
    const cut = external(
      async () =>
        new Response(
          new ReadableStream({
            pull: (c) => c.error(new BodyTooLargeError(11, 10)),
          })
        )
    );
    expect(await cut('https://gate.example.com/media/1', DOC)).toEqual({
      ok: false,
      outcome: 'failed',
      error: 'too large',
    });
  });

  describe('with the default external fetch', () => {
    let tcp: net.Server;
    let gateway: http.Server;
    let port: number;
    let connections: number;
    const listen = (server: net.Server) =>
      new Promise<number>((done) =>
        server.listen(0, '127.0.0.1', () =>
          done((server.address() as AddressInfo).port)
        )
      );
    /** The gateway's answer, whatever name the next https request asks. */
    const stubFirstHop = async (handler: http.RequestListener) => {
      gateway = http.createServer(handler);
      const gatewayPort = await listen(gateway);
      vi.spyOn(https, 'request').mockImplementationOnce(((
        _options: unknown,
        onResponse: (res: http.IncomingMessage) => void
      ) =>
        http.request(
          { host: '127.0.0.1', port: gatewayPort, agent: false },
          onResponse
        )) as never);
    };
    // Nothing stubbed: a plain `fetch` here would reach the TCP server.
    const download = (maxBytes?: number) =>
      makeDownload({ baseUrl: base, serviceKey: 'svc-key', maxBytes });

    beforeEach(async () => {
      connections = 0;
      tcp = net.createServer((socket) => {
        connections++;
        socket.destroy();
      });
      port = await listen(tcp);
      // Every name is the attacker's: it resolves to this machine.
      vi.spyOn(dns, 'lookup').mockImplementation(((
        _host: string,
        options: { all?: boolean },
        callback: (...args: unknown[]) => void
      ) =>
        options.all
          ? callback(null, [{ address: '127.0.0.1', family: 4 }])
          : callback(null, '127.0.0.1', 4)) as never);
      vi.spyOn(dns.promises, 'lookup').mockResolvedValue([
        { address: '127.0.0.1', family: 4 },
      ] as never);
      syncBuiltinESMExports();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await new Promise((done) => tcp.close(done));
      if (gateway?.listening) await new Promise((done) => gateway.close(done));
    });

    it('never connects to a public name that resolves to a private address', async () => {
      const got = await download()(
        `https://files.example.com:${port}/a.pdf`,
        DOC
      );
      expect(connections).toBe(0);
      expect(got).toEqual({
        ok: false,
        outcome: 'failed',
        error: 'unsupported media URL',
      });
    });

    it('never connects to one behind a redirect', async () => {
      await stubFirstHop((_req, res) => {
        res.writeHead(302, {
          location: `https://files.example.com:${port}/a.pdf`,
        });
        res.end();
      });
      const got = await download()(
        `https://gate.example.com:${port}/media/1`,
        DOC
      );
      expect(connections).toBe(0);
      expect(got).toEqual({
        ok: false,
        outcome: 'failed',
        error: 'unsupported media URL',
      });
      // The stubbed hop was used: this is the second one's refusal.
      expect(https.request).toHaveBeenCalledTimes(2);
    });

    it('cuts off a small body that unpacks past the limit', async () => {
      await stubFirstHop((_req, res) => {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end(gzipSync(Buffer.alloc(1024 * 1024)));
      });
      expect(
        await download(1000)('https://gate.example.com/media/1', DOC)
      ).toEqual({ ok: false, outcome: 'failed', error: 'too large' });
    });
  });
});

describe('makeStorageDownload', () => {
  const base = 'http://127.0.0.1:8000/';
  type Call = { url: string; init?: RequestInit };
  const fetcher = (answer: () => Response) => {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return answer();
    };
    return { calls, fetchImpl };
  };

  it('fetches a case-files object from the base with the service key, encoding each segment', async () => {
    const { calls, fetchImpl } = fetcher(() => new Response('PDF'));
    const download = makeStorageDownload({
      baseUrl: base,
      serviceKey: 'svc-key',
      fetchImpl,
    });
    const got = await download('case-files', 'account-1/case 7/a?b#c%.pdf');
    expect(got).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'http://127.0.0.1:8000/storage/v1/object/case-files/account-1/case%207/a%3Fb%23c%25.pdf'
    );
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get('apikey')).toBe('svc-key');
    expect(headers.get('authorization')).toBe('Bearer svc-key');
    expect(calls[0].init?.redirect).toBe('manual');
  });

  it.each([
    ['another bucket', 'chat-media', 'account-1/a.pdf'],
    ['a public-looking bucket', 'public/case-files', 'a.pdf'],
    ['no bucket', null, 'account-1/a.pdf'],
    ['a leading slash', 'case-files', '/account-1/a.pdf'],
    ['a .. segment', 'case-files', 'account-1/../other/a.pdf'],
    ['a final .. segment', 'case-files', 'account-1/..'],
    ['a blank path', 'case-files', ' \t'],
    ['no path', 'case-files', null],
  ])('refuses %s without any fetch', async (_label, bucket, path) => {
    const { calls, fetchImpl } = fetcher(() => new Response('x'));
    const download = makeStorageDownload({
      baseUrl: base,
      serviceKey: 'svc-key',
      fetchImpl,
    });
    expect(await download(bucket, path)).toEqual({
      ok: false,
      outcome: 'failed',
      error: 'unsupported storage location',
    });
    expect(calls).toEqual([]);
  });

  it('never follows a redirect', async () => {
    const { calls, fetchImpl } = fetcher(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example.com/a.pdf' },
        })
    );
    const download = makeStorageDownload({
      baseUrl: base,
      serviceKey: 'svc-key',
      fetchImpl,
    });
    expect(await download('case-files', 'account-1/a.pdf')).toEqual({
      ok: false,
      outcome: 'failed',
      error: 'storage redirect refused',
    });
    expect(calls).toHaveLength(1);
  });

  it('caps the size like any other download', async () => {
    const { fetchImpl } = fetcher(() => new Response('0123456789'));
    const download = makeStorageDownload({
      baseUrl: base,
      serviceKey: 'svc-key',
      fetchImpl,
      maxBytes: 4,
    });
    expect(await download('case-files', 'a.pdf')).toEqual({
      ok: false,
      outcome: 'failed',
      error: 'too large',
    });
  });
});

describe('parseMountPoints', () => {
  it('reads the 5th field and decodes octal escapes', () => {
    const text = [
      '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
      '95 22 0:50 / /mnt/nas-share rw,relatime shared:60 - cifs //nas/share rw',
      '96 22 0:51 / /mnt/my\\040share rw - cifs //nas/b rw',
      '',
    ].join('\n');
    expect(parseMountPoints(text)).toEqual([
      '/',
      '/mnt/nas-share',
      '/mnt/my share',
    ]);
  });
});

describe('fileNameFor', () => {
  const at = '2026-03-04T21:30:00Z';
  const doc = (over: Partial<ClaimedDoc>) => ({
    kind: 'document' as const,
    mime: null,
    original_name: null,
    caption: null,
    received_at: at,
    ...over,
  });

  it('dates the name in the configured time zone', () => {
    const d = doc({ original_name: 'Passport.PDF' });
    expect(fileNameFor(d, 'Asia/Dubai')).toBe('2026-03-05 0130 Passport.pdf');
    expect(fileNameFor(d, 'UTC')).toBe('2026-03-04 2130 Passport.pdf');
  });

  it('names an image after the first line of its caption, else photo', () => {
    const img = doc({
      kind: 'image',
      mime: 'image/jpeg',
      caption: 'Emirates ID front\nsecond line',
    });
    expect(fileNameFor(img, 'UTC')).toBe(
      '2026-03-04 2130 Emirates ID front.jpg'
    );
    expect(fileNameFor(doc({ kind: 'image', mime: 'image/png' }), 'UTC')).toBe(
      '2026-03-04 2130 photo.png'
    );
  });

  it('takes the extension from the MIME when the name has none', () => {
    expect(
      fileNameFor(
        doc({
          caption: 'Salary certificate',
          mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        }),
        'UTC'
      )
    ).toBe('2026-03-04 2130 Salary certificate.docx');
    expect(fileNameFor(doc({ mime: 'application/x-unknown' }), 'UTC')).toBe(
      '2026-03-04 2130 document.bin'
    );
  });

  it('sanitizes reserved characters and leading dots', () => {
    expect(fileNameFor(doc({ original_name: 'a/b:c*?.pdf' }), 'UTC')).toBe(
      '2026-03-04 2130 a-b-c--.pdf'
    );
    expect(sanitizeBase('...hidden  name. ', 'x')).toBe('hidden name');
    expect(sanitizeBase(' .. ', 'document')).toBe('document');
  });

  it('keeps Arabic', () => {
    expect(fileNameFor(doc({ original_name: 'كشف حساب.pdf' }), 'UTC')).toBe(
      '2026-03-04 2130 كشف حساب.pdf'
    );
  });

  it('caps a long name at 200 bytes without splitting a code point', () => {
    const name = fileNameFor(
      doc({ original_name: `${'ب'.repeat(300)}.pdf` }),
      'UTC'
    );
    expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(200);
    expect(name.endsWith('.pdf')).toBe(true);
    expect(name).not.toContain('�');
    expect(Buffer.from(name, 'utf8').toString('utf8')).toBe(name);
    // 200 - "2026-03-04 2130 " (16) - ".pdf" (4) = 180 bytes = 90 letters.
    expect(name).toBe(`2026-03-04 2130 ${'ب'.repeat(90)}.pdf`);
  });
});

describe('fileNameFor with a detected type', () => {
  const at = '2026-03-04T21:30:00Z';
  const stamp = '2026-03-04 2130';
  const named = (
    original_name: string | null,
    label: string,
    over: Partial<ClaimedDoc> = {}
  ) =>
    fileNameFor(
      {
        kind: 'document',
        mime: null,
        original_name,
        caption: null,
        received_at: at,
        ...over,
      },
      'UTC',
      label
    ).slice(stamp.length + 1);
  const image = (caption: string | null, label: string, mime = 'image/jpeg') =>
    named(null, label, { kind: 'image', mime, caption });

  it('leaves the untyped name alone without a label', () => {
    const d = {
      kind: 'document' as const,
      mime: null,
      original_name: 'Ahmed passport.pdf',
      caption: null,
      received_at: at,
    };
    expect(fileNameFor(d, 'UTC', null)).toBe(fileNameFor(d, 'UTC'));
    expect(fileNameFor(d, 'UTC', '')).toBe(`${stamp} Ahmed passport.pdf`);
  });

  it.each([
    ['IMG-20251130-WA0012.jpg', 'Passport', 'Passport.jpg'],
    ['Ahmed passport.pdf', 'Passport', 'Passport - Ahmed passport.pdf'],
    ['Trade License 2025.pdf', 'Trade licence', 'Trade licence.pdf'],
    [
      'Bank statement Oct 2026.pdf',
      'Bank statement',
      'Bank statement - Oct 2026.pdf',
    ],
    ['WhatsApp Image 2025-11-30 at 14.32.11.jpeg', 'Passport', 'Passport.jpeg'],
    ['CamScanner 11-30-2025 14.32.pdf', 'Emirates ID', 'Emirates ID.pdf'],
    ['scan0001.pdf', 'Passport', 'Passport.pdf'],
    ['document.pdf', 'Passport', 'Passport.pdf'],
    ['Doc1.pdf', 'Passport', 'Passport.pdf'],
    ['PXL_20251130_101010123.jpg', 'Passport', 'Passport.jpg'],
    ['Screenshot_20251130-101010.png', 'Emirates ID', 'Emirates ID.png'],
    [
      '3f2b8c1e-9a4d-4e2b-8f6a-1c2d3e4f5a6b.pdf',
      'Bank statement',
      'Bank statement.pdf',
    ],
    ['passport copy.pdf', 'Passport', 'Passport.pdf'],
    ['جواز سفر احمد.pdf', 'Passport', 'Passport - جواز سفر احمد.pdf'],
  ])('names %s typed %s as %s', (original, label, expected) => {
    expect(named(original, label)).toBe(expected);
  });

  it('types an image by its caption, never the photo fallback', () => {
    expect(image('Emirates ID front', 'Emirates ID')).toBe(
      'Emirates ID - front.jpg'
    );
    expect(image(null, 'Emirates ID')).toBe('Emirates ID.jpg');
    expect(image('photo', 'Passport', 'image/png')).toBe('Passport.png');
  });

  it('cuts the rest, never the label, at 200 bytes', () => {
    const long = named(`Ahmed ${'ب'.repeat(300)}.pdf`, 'Bank statement');
    const full = `${stamp} ${long}`;
    expect(Buffer.byteLength(full, 'utf8')).toBeLessThanOrEqual(200);
    expect(long.startsWith('Bank statement - Ahmed ب')).toBe(true);
    expect(long.endsWith('ب.pdf')).toBe(true);
    expect(long).not.toContain('�');
  });

  it('drops " - " when nothing of the rest fits', () => {
    const label = 'L'.repeat(178);
    expect(named('Ahmed.pdf', label)).toBe(`${label}.pdf`);
  });
});

describe('resolveMediaUrl', () => {
  it('names our own object on any origin and under a path prefix', () => {
    for (const origin of [
      'https://old-tunnel.trycloudflare.com',
      'https://crm.example.com/supabase',
      'http://127.0.0.1:8000',
    ]) {
      expect(
        resolveMediaUrl(
          `${origin}/storage/v1/object/public/chat-media/account-${ACCOUNT}/inbound/a.jpg`
        )
      ).toEqual({
        ok: true,
        own: {
          bucket: 'chat-media',
          path: `account-${ACCOUNT}/inbound/a.jpg`,
          accountId: ACCOUNT,
        },
      });
    }
  });

  it('allows other https URLs and refuses everything else', () => {
    expect(resolveMediaUrl('https://gate.whapi.cloud/media/1')).toEqual({
      ok: true,
      own: null,
      url: 'https://gate.whapi.cloud/media/1',
    });
    for (const url of [
      'http://gate.whapi.cloud/media/1',
      'file:///etc/passwd',
      'not a url',
      'https://crm.example.com/supabase/storage/v1/object/call-recordings/a.mp3',
    ]) {
      expect(resolveMediaUrl(url)).toEqual({ ok: false });
    }
  });
});

describe('isSafeExternalUrl', () => {
  it('judges an IP literal as the app does, every spelling of it', () => {
    for (const host of [
      '10.0.0.5',
      '[::ffff:127.0.0.1]',
      '[64:ff9b::7f00:1]',
      '[2002:7f00:1::]',
      '198.18.0.1',
      'LOCALHOST.',
    ]) {
      expect(isSafeExternalUrl(new URL(`https://${host}/a.pdf`))).toBe(false);
    }
    expect(isSafeExternalUrl(new URL('https://93.184.216.34/a.pdf'))).toBe(
      true
    );
  });
});

describe('loadConfig', () => {
  it('names what is missing', () => {
    const r = loadConfig({});
    expect('error' in r && r.error).toMatch(
      /missing configuration: .*SUPABASE_SERVICE_ROLE_KEY/
    );
  });
  it('refuses a root outside the mount', () => {
    const r = loadConfig({
      SUPABASE_INTERNAL_URL: 'http://127.0.0.1:8000',
      SUPABASE_SERVICE_ROLE_KEY: 'k',
      CUSTOMER_DOCS_NAS_MOUNT: '/mnt/nas-share',
      CUSTOMER_DOCS_NAS_ROOT: '/mnt/other',
    });
    expect('error' in r && r.error).toMatch(/inside/);
  });

  const env = {
    SUPABASE_INTERNAL_URL: 'http://127.0.0.1:8000',
    SUPABASE_SERVICE_ROLE_KEY: 'k',
    CUSTOMER_DOCS_NAS_MOUNT: '/mnt/nas-share',
    CUSTOMER_DOCS_NAS_ROOT: '/mnt/nas-share/Customer Documents',
  };
  const configOf = (over: Record<string, string>) => {
    const r = loadConfig({ ...env, ...over });
    return 'config' in r ? r.config : r.error;
  };

  it('detects document types unless switched off', () => {
    expect(configOf({})).toMatchObject({ detect: true, ocrLangs: 'eng+ara' });
    for (const on of ['', 'on', '1', 'true', ' TRUE ']) {
      expect(configOf({ CUSTOMER_DOCS_DETECT: on })).toMatchObject({
        detect: true,
      });
    }
    for (const off of ['off', '0', 'false', 'Off']) {
      expect(configOf({ CUSTOMER_DOCS_DETECT: off })).toMatchObject({
        detect: false,
      });
    }
    expect(configOf({ CUSTOMER_DOCS_DETECT: 'yes' })).toMatch(
      /invalid configuration: CUSTOMER_DOCS_DETECT/
    );
  });

  it('takes an OCR language list and refuses anything else', () => {
    expect(configOf({ CUSTOMER_DOCS_OCR_LANGS: 'eng' })).toMatchObject({
      ocrLangs: 'eng',
    });
    expect(
      configOf({ CUSTOMER_DOCS_OCR_LANGS: 'eng+ara+chi_sim' })
    ).toMatchObject({ ocrLangs: 'eng+ara+chi_sim' });
    for (const bad of ['eng ara', 'eng+', '-l eng', 'ENG', 'eng;rm']) {
      expect(configOf({ CUSTOMER_DOCS_OCR_LANGS: bad })).toMatch(
        /invalid configuration: CUSTOMER_DOCS_OCR_LANGS/
      );
    }
  });
});

describe('processBatch', () => {
  let mount: string;
  let root: string;
  let config: WorkerConfig;
  let settled: Record<string, unknown>[];
  let calls: string[];
  let existing: string | null;
  let rows: ClaimedDoc[];

  const mountinfo = () =>
    Promise.resolve(`95 22 0:50 / ${mount} rw - cifs //nas/s rw\n`);
  const row = (over: Partial<ClaimedDoc> = {}): ClaimedDoc => ({
    id: DOC,
    folder_id: 'f1',
    ref: 'TC-000123',
    kind: 'document',
    mime: 'application/pdf',
    original_name: 'Passport.pdf',
    caption: null,
    media_url: `https://tunnel.example.com/storage/v1/object/public/chat-media/account-${ACCOUNT}/x.pdf`,
    received_at: '2026-03-04T21:30:00Z',
    attempts: 1,
    claimed_at: CLAIMED_AT,
    storage_bucket: null,
    storage_path: null,
    ...over,
  });
  const rpc = async (name: string, args: Record<string, unknown>) => {
    calls.push(name);
    if (name === 'customer_documents_claim') return rows;
    if (name === 'customer_documents_existing') return existing;
    settled.push(args);
    return 'done';
  };
  const bytesOf = (s: string) => new TextEncoder().encode(s);
  const okDownload = (s: string) => async () => ({
    ok: true as const,
    bytes: bytesOf(s),
  });

  beforeEach(async () => {
    mount = await mkdtemp(join(tmpdir(), 'nas-worker-'));
    root = join(mount, 'Customer Documents');
    config = {
      baseUrl: 'http://127.0.0.1:8000',
      serviceKey: 'k',
      nasRoot: root,
      nasMount: mount,
      timeZone: 'Asia/Dubai',
      pollSeconds: 20,
      batchSize: BATCH_SIZE,
      detect: false,
      ocrLangs: 'eng+ara',
    };
    settled = [];
    calls = [];
    existing = null;
    rows = [row()];
  });
  afterEach(async () => {
    await rm(mount, { recursive: true, force: true });
  });

  it('stores the file under the ref with the dated name', async () => {
    const r = await processBatch({
      config,
      rpc,
      download: okDownload('PDF-1'),
      readMountInfo: mountinfo,
    });
    expect(r).toMatchObject({ ready: true, claimed: 1, stored: 1 });
    const name = '2026-03-05 0130 Passport.pdf';
    expect(await readFile(join(root, 'TC-000123', name), 'utf8')).toBe('PDF-1');
    expect(
      await readFile(join(root, '.wacrm-customer-docs'), 'utf8')
    ).toContain('wacrm');
    expect(settled[0]).toMatchObject({
      p_outcome: 'stored',
      p_size: 5,
      p_nas_name: name,
      p_error: null,
    });
    expect(settled[0].p_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('never overwrites: a taken name gets " (2)"', async () => {
    await mkdir(join(root, 'TC-000123'), { recursive: true });
    await writeFile(
      join(root, 'TC-000123', '2026-03-05 0130 Passport.pdf'),
      'OLD'
    );
    const r = await processBatch({
      config,
      rpc,
      download: okDownload('NEW'),
      readMountInfo: mountinfo,
    });
    expect(r).toMatchObject({ stored: 1 });
    expect(
      await readFile(
        join(root, 'TC-000123', '2026-03-05 0130 Passport.pdf'),
        'utf8'
      )
    ).toBe('OLD');
    expect(
      await readFile(
        join(root, 'TC-000123', '2026-03-05 0130 Passport (2).pdf'),
        'utf8'
      )
    ).toBe('NEW');
    expect(settled[0]).toMatchObject({
      p_nas_name: '2026-03-05 0130 Passport (2).pdf',
    });
  });

  it('settles a known sha as duplicate and writes nothing', async () => {
    existing = '2026-01-01 1000 Passport.pdf';
    const r = await processBatch({
      config,
      rpc,
      download: okDownload('PDF-1'),
      readMountInfo: mountinfo,
    });
    expect(r).toMatchObject({ duplicate: 1, stored: 0 });
    expect(settled[0]).toMatchObject({
      p_outcome: 'duplicate',
      p_size: 5,
      p_nas_name: null,
    });
    await expect(readdir(join(root, 'TC-000123'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('retries a download error and fails an oversize file, batch continues', async () => {
    rows = [
      row({ id: 'a1' }),
      row({ id: 'b2' }),
      row({ id: 'c3', media_url: 'http://x.example/a.pdf' }),
    ];
    const fetchImpl = async (url: string) => {
      expect(url.startsWith('http://127.0.0.1:8000/storage/v1/object/')).toBe(
        true
      );
      return rows.length && settled.length === 0
        ? new Response('nope', { status: 503 })
        : new Response('0123456789ABCDEF');
    };
    const download = makeDownload({
      baseUrl: config.baseUrl,
      serviceKey: config.serviceKey,
      accountOf: async () => ACCOUNT,
      fetchImpl,
      maxBytes: 10,
    });
    const r = await processBatch({
      config,
      rpc,
      download,
      readMountInfo: mountinfo,
    });
    expect(r).toMatchObject({ claimed: 3, retry: 1, failed: 2, stored: 0 });
    expect(settled.map((s) => [s.p_id, s.p_outcome, s.p_error])).toEqual([
      ['a1', 'retry', 'download HTTP 503'],
      ['b2', 'failed', 'too large'],
      ['c3', 'failed', 'unsupported media URL'],
    ]);
    await expect(readdir(join(root, 'TC-000123'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('claims nothing while the share is not mounted, and creates nothing', async () => {
    const r = await processBatch({
      config,
      rpc,
      download: okDownload('x'),
      readMountInfo: async () => '22 1 8:1 / / rw - ext4 /dev/sda1 rw\n',
    });
    expect(r).toEqual({ ready: false, reason: 'NAS share is not mounted' });
    expect(calls).toEqual([]);
    expect(await readdir(mount)).toEqual([]);
  });

  const tree = async () =>
    ((await readdir(mount, { recursive: true })) as string[]).sort();
  const name = '2026-03-05 0130 Passport.pdf';
  const inRef = (n: string) => join(root, 'TC-000123', n);

  it('stops the batch when the mount goes between rows, creating and settling nothing more', async () => {
    rows = [
      row({ id: 'a1' }),
      row({ id: 'b2', ref: 'TC-000456' }),
      row({ id: 'c3', ref: 'TC-000789' }),
    ];
    // Batch check and row a1's re-check see the mount; b2's does not.
    let reads = 0;
    const readMountInfo = async () =>
      ++reads <= 2 ? mountinfo() : '22 1 8:1 / / rw - ext4 /dev/sda1 rw\n';
    const downloaded: string[] = [];
    const r = await processBatch({
      config,
      rpc,
      download: async (url) => {
        downloaded.push(url);
        return { ok: true, bytes: bytesOf('PDF-1') };
      },
      readMountInfo,
    });
    expect(r).toEqual({ ready: false, reason: 'NAS share is not mounted' });
    expect(downloaded).toHaveLength(1);
    expect(settled.map((s) => [s.p_id, s.p_outcome])).toEqual([
      ['a1', 'stored'],
    ]);
    expect(await tree()).toEqual(
      [
        'Customer Documents',
        'Customer Documents/.incoming',
        'Customer Documents/.wacrm-customer-docs',
        'Customer Documents/TC-000123',
        `Customer Documents/TC-000123/${name}`,
      ].sort()
    );
  });

  it('never recreates a root that vanished after the check', async () => {
    const r = await processBatch({
      config,
      rpc,
      download: async () => {
        await rm(root, { recursive: true, force: true });
        return { ok: true, bytes: bytesOf('PDF-1') };
      },
      readMountInfo: mountinfo,
    });
    expect(r).toMatchObject({ ready: false });
    expect(settled).toEqual([]);
    expect(await readdir(mount)).toEqual([]);
  });

  // A file that appears at `target` right after the free-name check.
  const plantOnMiss = (target: string, body: string): FsOps => {
    let planted = false;
    return {
      ...nodeFs,
      stat: async (p) => {
        try {
          return await nodeFs.stat(p);
        } catch (e) {
          if (p === target && !planted) {
            planted = true;
            await writeFile(p, body);
          }
          throw e;
        }
      },
    };
  };

  it('never overwrites a file that appears at the chosen name before publishing', async () => {
    const r = await processBatch({
      config,
      rpc,
      download: okDownload('OURS'),
      readMountInfo: mountinfo,
      fs: plantOnMiss(inRef(name), 'THEIRS'),
    });
    expect(r).toMatchObject({ stored: 1 });
    expect(await readFile(inRef(name), 'utf8')).toBe('THEIRS');
    const second = '2026-03-05 0130 Passport (2).pdf';
    expect(await readFile(inRef(second), 'utf8')).toBe('OURS');
    expect(settled[0]).toMatchObject({ p_nas_name: second });
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('publishes by exclusive copy when hard links are refused', async () => {
    const links: string[] = [];
    const fs: FsOps = {
      ...plantOnMiss(inRef(name), 'THEIRS'),
      link: async (_from, to) => {
        links.push(to);
        throw Object.assign(new Error('link'), {
          code: 'EPERM',
          syscall: 'link',
        });
      },
    };
    const r = await processBatch({
      config,
      rpc,
      download: okDownload('OURS'),
      readMountInfo: mountinfo,
      fs,
    });
    expect(r).toMatchObject({ stored: 1 });
    expect(links.length).toBeGreaterThan(0);
    expect(await readFile(inRef(name), 'utf8')).toBe('THEIRS');
    const second = '2026-03-05 0130 Passport (2).pdf';
    expect(await readFile(inRef(second), 'utf8')).toBe('OURS');
    expect(settled[0]).toMatchObject({ p_nas_name: second });
    expect(await readdir(join(root, '.incoming'))).toEqual([]);
  });

  it('adopts an identical file an earlier attempt published, writing nothing', async () => {
    await mkdir(join(root, 'TC-000123'), { recursive: true });
    await writeFile(inRef(name), 'OTHER');
    const second = '2026-03-05 0130 Passport (2).pdf';
    await writeFile(inRef(second), 'PDF-1');
    const r = await processBatch({
      config,
      rpc,
      download: okDownload('PDF-1'),
      readMountInfo: mountinfo,
    });
    expect(r).toMatchObject({ stored: 1 });
    expect(settled[0]).toMatchObject({
      p_outcome: 'stored',
      p_nas_name: second,
      p_size: 5,
    });
    expect((await readdir(join(root, 'TC-000123'))).sort()).toEqual(
      [name, second].sort()
    );
    expect(await readFile(inRef(name), 'utf8')).toBe('OTHER');
  });

  it('does not adopt a same-name, same-size file with different bytes', async () => {
    await mkdir(join(root, 'TC-000123'), { recursive: true });
    await writeFile(inRef(name), 'PDF-2');
    const r = await processBatch({
      config,
      rpc,
      download: okDownload('PDF-1'),
      readMountInfo: mountinfo,
    });
    expect(r).toMatchObject({ stored: 1 });
    const second = '2026-03-05 0130 Passport (2).pdf';
    expect(settled[0]).toMatchObject({ p_nas_name: second });
    expect(await readFile(inRef(name), 'utf8')).toBe('PDF-2');
    expect(await readFile(inRef(second), 'utf8')).toBe('PDF-1');
  });

  describe('document types', () => {
    const typedName = '2026-03-05 0130 Passport.pdf';
    const untypedName = '2026-03-05 0130 scan0001.pdf';
    let detected: Uint8Array[];
    const detectAs =
      (label: string | null) =>
      async (bytes: Uint8Array): Promise<{ label: string } | null> => {
        detected.push(bytes);
        return label === null ? null : { label };
      };

    beforeEach(() => {
      config = { ...config, detect: true };
      rows = [row({ original_name: 'scan0001.pdf' })];
      detected = [];
    });

    it('names a stored copy by its detected type', async () => {
      const r = await processBatch({
        config,
        rpc,
        download: okDownload('PDF-1'),
        readMountInfo: mountinfo,
        detect: detectAs('Passport'),
      });
      expect(r).toMatchObject({ stored: 1, typed: 1 });
      expect(new TextDecoder().decode(detected[0])).toBe('PDF-1');
      expect(settled[0]).toMatchObject({
        p_outcome: 'stored',
        p_nas_name: typedName,
      });
      expect(await readFile(inRef(typedName), 'utf8')).toBe('PDF-1');
    });

    it.each([
      [
        'throws',
        async () => {
          throw new Error('tesseract crashed');
        },
      ],
      ['finds nothing', async () => null],
      ['answers garbage', async () => ({ label: 42 }) as never],
    ])(
      'stores under the untyped name when detection %s',
      async (_how, detect) => {
        const r = await processBatch({
          config,
          rpc,
          download: okDownload('PDF-1'),
          readMountInfo: mountinfo,
          detect,
        });
        expect(r).toMatchObject({ stored: 1, typed: 0, retry: 0, failed: 0 });
        expect(settled[0]).toMatchObject({
          p_outcome: 'stored',
          p_nas_name: untypedName,
        });
      }
    );

    it('never detects when switched off', async () => {
      const r = await processBatch({
        config: { ...config, detect: false },
        rpc,
        download: okDownload('PDF-1'),
        readMountInfo: mountinfo,
        detect: detectAs('Passport'),
      });
      expect(r).toMatchObject({ stored: 1, typed: 0 });
      expect(detected).toEqual([]);
      expect(settled[0]).toMatchObject({ p_nas_name: untypedName });
    });

    describe('the per-batch detection budget', () => {
      const ID2 = '11111111-2222-3333-4444-666666666666';
      const ID3 = '11111111-2222-3333-4444-777777777777';
      const threeRows = () => [
        row({ original_name: 'a.pdf' }),
        row({ id: ID2, ref: 'TC-000124', original_name: 'b.pdf' }),
        row({ id: ID3, ref: 'TC-000125', original_name: 'c.pdf' }),
      ];
      const byDoc = async (url: string, id: string) => ({
        ok: true as const,
        bytes: bytesOf(`PDF-${id}`),
      });

      it('stops detecting once the batch has outrun the budget', async () => {
        rows = threeRows();
        let t = 0;
        const slow = async (bytes: Uint8Array) => {
          detected.push(bytes);
          t += DETECT_BATCH_BUDGET_MS + 1; // the first file is the slow one
          return { label: 'Passport' };
        };
        const r = await processBatch({
          config,
          rpc,
          download: byDoc,
          readMountInfo: mountinfo,
          detect: slow,
          monoNow: () => t,
        });
        expect(r).toMatchObject({ stored: 3, typed: 1, budgetUntyped: 2 });
        expect(detected).toHaveLength(1);
        expect(settled.map((s) => s.p_nas_name)).toEqual([
          '2026-03-05 0130 Passport - a.pdf',
          '2026-03-05 0130 b.pdf',
          '2026-03-05 0130 c.pdf',
        ]);
      });

      // The first row's detection moves the clock to `elapsed` ms.
      const runWithElapsed = (elapsed: number) => {
        rows = threeRows();
        let t = 0;
        return processBatch({
          config,
          rpc,
          download: byDoc,
          readMountInfo: mountinfo,
          detect: async (bytes) => {
            detected.push(bytes);
            t = elapsed;
            return { label: 'Passport' };
          },
          monoNow: () => t,
        });
      };

      it('detects every row one millisecond inside the budget', async () => {
        const r = await runWithElapsed(DETECT_BATCH_BUDGET_MS - 1);
        expect(r).toMatchObject({ stored: 3, typed: 3, budgetUntyped: 0 });
        expect(detected).toHaveLength(3);
      });

      it('stops detecting at exactly the budget', async () => {
        const r = await runWithElapsed(DETECT_BATCH_BUDGET_MS);
        expect(r).toMatchObject({ stored: 3, typed: 1, budgetUntyped: 2 });
        expect(detected).toHaveLength(1);
      });

      it('names the skipped rows in the batch summary', async () => {
        rows = threeRows();
        let t = 0;
        const lines: string[] = [];
        await runWorker(config, {
          once: true,
          rpc,
          download: byDoc,
          readMountInfo: mountinfo,
          detect: async () => {
            t = DETECT_BATCH_BUDGET_MS;
            return { label: 'Passport' };
          },
          missingTools: async () => [],
          monoNow: () => t,
          log: (line) => lines.push(line),
        });
        expect(lines).toContain(
          'batch: claimed 3, stored 3, typed 1, duplicate 0, retry 0, failed 0, untyped (time budget) 2'
        );
      });
    });

    it('never detects a duplicate', async () => {
      existing = '2026-01-01 1000 Passport.pdf';
      const r = await processBatch({
        config,
        rpc,
        download: okDownload('PDF-1'),
        readMountInfo: mountinfo,
        detect: detectAs('Passport'),
      });
      expect(r).toMatchObject({ duplicate: 1, typed: 0 });
      expect(detected).toEqual([]);
    });

    it('adopts an untyped copy an earlier attempt wrote, writing no typed one', async () => {
      // The earlier attempt found no type (a tool missing, a timeout);
      // this one does. The file is the same: adopt it, don't file it twice.
      await mkdir(join(root, 'TC-000123'), { recursive: true });
      await writeFile(inRef(untypedName), 'PDF-1');
      const r = await processBatch({
        config,
        rpc,
        download: okDownload('PDF-1'),
        readMountInfo: mountinfo,
        detect: detectAs('Passport'),
      });
      expect(r).toMatchObject({ stored: 1, typed: 0 });
      expect(settled[0]).toMatchObject({
        p_outcome: 'stored',
        p_nas_name: untypedName,
      });
      expect(await readdir(join(root, 'TC-000123'))).toEqual([untypedName]);
    });

    it('reports detection at start and the typed count per batch', async () => {
      rows = [
        row({ id: 'a1', original_name: 'scan0001.pdf' }),
        row({ id: 'b2', original_name: 'Doc1.pdf' }),
      ];
      const labels = ['Passport', null];
      const lines: string[] = [];
      const { exitCode } = await runWorker(config, {
        once: true,
        rpc,
        download: okDownload('PDF-1'),
        readMountInfo: mountinfo,
        detect: async () => {
          const label = labels.shift();
          return label ? { label } : null;
        },
        missingTools: async () => ['pdftoppm', 'tesseract'],
        log: (line) => lines.push(line),
      });
      expect(exitCode).toBe(0);
      expect(lines[0]).toBe('document types: on; missing pdftoppm, tesseract');
      expect(lines).toContain(
        'batch: claimed 2, stored 2, typed 1, duplicate 0, retry 0, failed 0'
      );
    });

    it('says detection is off, without looking for tools', async () => {
      rows = [];
      const lines: string[] = [];
      let looked = false;
      await runWorker(
        { ...config, detect: false },
        {
          once: true,
          rpc,
          download: okDownload('x'),
          readMountInfo: mountinfo,
          missingTools: async () => {
            looked = true;
            return [];
          },
          log: (line) => lines.push(line),
        }
      );
      expect(lines[0]).toBe('document types: off');
      expect(looked).toBe(false);
    });
  });

  describe('storage-pair rows (180)', () => {
    type Call = { url: string; init?: RequestInit };
    let fetched: Call[];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      fetched.push({ url, init });
      return new Response('CASE-PDF');
    };
    const wired = () => ({
      download: makeDownload({
        baseUrl: config.baseUrl,
        serviceKey: 'svc-key',
        accountOf: async (id) => (id === DOC ? ACCOUNT : OTHER_ACCOUNT),
        fetchImpl,
      }),
      storageDownload: makeStorageDownload({
        baseUrl: config.baseUrl,
        serviceKey: 'svc-key',
        fetchImpl,
      }),
    });
    const storageRow = (over: Partial<ClaimedDoc> = {}) =>
      row({
        media_url: null,
        storage_bucket: 'case-files',
        storage_path: 'account-1/case-9/Case file.pdf',
        original_name: 'Case file.pdf',
        ...over,
      });
    beforeEach(() => {
      fetched = [];
    });

    it('fetches the object with the service key and files it like any document', async () => {
      rows = [storageRow()];
      const r = await processBatch({
        config,
        rpc,
        ...wired(),
        readMountInfo: mountinfo,
      });
      expect(r).toMatchObject({ ready: true, claimed: 1, stored: 1 });
      expect(fetched).toHaveLength(1);
      expect(fetched[0].url).toBe(
        'http://127.0.0.1:8000/storage/v1/object/case-files/account-1/case-9/Case%20file.pdf'
      );
      const headers = new Headers(fetched[0].init?.headers);
      expect(headers.get('apikey')).toBe('svc-key');
      expect(headers.get('authorization')).toBe('Bearer svc-key');
      const name = '2026-03-05 0130 Case file.pdf';
      expect(await readFile(join(root, 'TC-000123', name), 'utf8')).toBe(
        'CASE-PDF'
      );
      expect(settled[0]).toMatchObject({
        p_outcome: 'stored',
        p_nas_name: name,
        p_claimed_at: CLAIMED_AT,
      });
    });

    it('fails another bucket or an unsafe path without any fetch', async () => {
      rows = [
        storageRow({ id: 'a1', storage_bucket: 'chat-media' }),
        storageRow({ id: 'b2', storage_path: '/account-1/a.pdf' }),
        storageRow({ id: 'c3', storage_path: 'account-1/../../a.pdf' }),
      ];
      const r = await processBatch({
        config,
        rpc,
        ...wired(),
        readMountInfo: mountinfo,
      });
      expect(r).toMatchObject({ claimed: 3, failed: 3, stored: 0 });
      expect(fetched).toEqual([]);
      expect(settled.map((s) => [s.p_id, s.p_outcome, s.p_error])).toEqual([
        ['a1', 'failed', 'unsupported storage location'],
        ['b2', 'failed', 'unsupported storage location'],
        ['c3', 'failed', 'unsupported storage location'],
      ]);
    });

    it('fails a row with neither a media_url nor a storage pair', async () => {
      rows = [row({ media_url: null })];
      const r = await processBatch({
        config,
        rpc,
        ...wired(),
        readMountInfo: mountinfo,
      });
      expect(r).toMatchObject({ failed: 1 });
      expect(fetched).toEqual([]);
      expect(settled[0]).toMatchObject({
        p_outcome: 'failed',
        p_error: 'no document location',
      });
    });

    it("reads a media_url row's object only in the row's own account", async () => {
      rows = [row(), row({ id: 'b2' })];
      const r = await processBatch({
        config,
        rpc,
        ...wired(),
        readMountInfo: mountinfo,
      });
      expect(r).toMatchObject({ claimed: 2, stored: 1, failed: 1 });
      expect(fetched.map((f) => f.url)).toEqual([
        `http://127.0.0.1:8000/storage/v1/object/authenticated/chat-media/account-${ACCOUNT}/x.pdf`,
      ]);
      expect(settled[1]).toMatchObject({
        p_id: 'b2',
        p_outcome: 'failed',
        p_error: 'media of another account',
      });
    });
  });

  it("settles with the claim's claimed_at string unchanged", async () => {
    await processBatch({
      config,
      rpc,
      download: okDownload('PDF-1'),
      readMountInfo: mountinfo,
    });
    expect(settled).toHaveLength(1);
    expect(settled[0].p_claimed_at).toBe(CLAIMED_AT);
  });

  it('logs a STALE_CLAIM refusal and goes on with the next row', async () => {
    rows = [row({ id: 'a1' }), row({ id: 'b2', original_name: 'Visa.pdf' })];
    const sent: Record<string, unknown>[] = [];
    // The real PostgREST client, so the refusal's hint is read off the body.
    const realRpc = makeRpc({
      baseUrl: config.baseUrl,
      serviceKey: 'k',
      fetchImpl: async (url, init) => {
        const name = url.split('/').pop();
        if (name === 'customer_documents_claim')
          return new Response(JSON.stringify(rows));
        if (name === 'customer_documents_existing') return new Response('null');
        const args = JSON.parse(String(init?.body));
        sent.push(args);
        if (args.p_id === 'a1')
          return new Response(
            JSON.stringify({
              message:
                'customer_documents_settle: document a1 is not held by this claim',
              hint: 'STALE_CLAIM',
            }),
            { status: 400 }
          );
        return new Response('"stored"');
      },
    });
    const lines: string[] = [];
    const r = await processBatch({
      config,
      rpc: realRpc,
      download: async () => ({
        ok: true as const,
        bytes: bytesOf(String(Math.random())),
      }),
      readMountInfo: mountinfo,
      log: (l) => lines.push(l),
    });
    expect(sent.map((s) => s.p_id)).toEqual(['a1', 'b2']);
    expect(r).toMatchObject({ claimed: 2, stored: 2, settleErrors: 0 });
    expect(lines).toEqual(['row a1 (TC-000123) settle refused: STALE_CLAIM']);
  });
});
