/**
 * The app's client for the WhatsApp history extractor sidecar
 * (scripts/wa-extractor, `POST /extract`). Server-only. Shaped after
 * `lib/conversion/client.ts`: WA_EXTRACTOR_URL / WA_EXTRACTOR_TOKEN are
 * read at call time (unset = not configured), plain http only to a
 * private host (`isPrivateHost`), redirects refused, every failure a code.
 *
 * The request carries the backup's key, so: the key is only ever a field
 * of the streamed body; no error, log or returned value carries it.
 * Staged files are up to 1 GiB (backup) and 4 GiB (media), so the
 * multipart body is a stream that reads one part at a time, opened only
 * when the body reaches it, with an exact Content-Length (Node 22's fetch
 * sends a stream with a declared length as-is, not chunked, and refuses a
 * length mismatch). The zip answer streams to a 0700 temp directory.
 */
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';

import { isPrivateHost } from '@/lib/conversion/client';

/** Upper bound for one extraction: the sidecar's 20 min deadline plus upload. */
export const EXTRACTOR_TIMEOUT_MS = 30 * 60_000;
/** The answer zip: media (4 GiB) + chat.json (512 MiB) + slack. */
export const EXTRACTOR_RESPONSE_MAX_BYTES = 6 * 1024 ** 3;
const ERROR_BODY_MAX_BYTES = 4 * 1024;

export const WA_HISTORY_SOURCES = [
  'android_crypt15',
  'android_crypt14',
  'android_crypt12',
  'android_plain',
] as const;
export type WaHistorySource = (typeof WA_HISTORY_SOURCES)[number];

/** The sidecar's own codes, passed through as they are. */
export const SIDECAR_ERROR_CODES = [
  'unauthorized',
  'too_large',
  'busy',
  'bad_request',
  'bad_key',
  'bad_backup',
  'no_chat',
  'timeout',
  'internal',
] as const;
const SIDECAR_CODES = new Set<string>(SIDECAR_ERROR_CODES);

export interface ExtractorConfig {
  url: string;
  token: string;
}

export function extractorConfig(
  env: Record<string, string | undefined> = process.env
): ExtractorConfig | null {
  const url = env.WA_EXTRACTOR_URL?.trim();
  const token = env.WA_EXTRACTOR_TOKEN?.trim();
  if (!url || !token) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // The body carries the backup and its key.
  if (parsed.protocol === 'http:' && !isPrivateHost(parsed.hostname)) {
    console.error(
      '[wa-history] WA_EXTRACTOR_URL is plain http to a public host; use https'
    );
    return null;
  }
  return { url: parsed.origin + parsed.pathname.replace(/\/+$/, ''), token };
}

/** One file part: its exact size and a thunk opening its bytes. */
export interface ExtractorFilePart {
  size: number;
  open(): Promise<ReadableStream<Uint8Array>>;
}

export interface ExtractRequest {
  source: WaHistorySource;
  /** Digits only, 6–15, with country code. */
  phone: string;
  /** 64 hex (crypt15); or `keyFile`; neither for android_plain. */
  key?: string | null;
  backup: ExtractorFilePart;
  keyFile?: ExtractorFilePart | null;
  waDb?: ExtractorFilePart | null;
  media?: ExtractorFilePart | null;
}

export type ExtractOutcome =
  | { ok: true; dir: string; zipPath: string }
  | {
      ok: false;
      /** A sidecar code, a part's code (thrown by `open`), or ours:
       *  key_required, unreachable, timeout, bad_response,
       *  staged_size_mismatch. Always `^[a-z_]{1,40}$`. */
      code: string;
    };

/** A file part failed while the body was streaming; `code` names it. */
export class ExtractorPartError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ExtractorPartError';
  }
}

const CODE_RE = /^[a-z_]{1,40}$/;
const enc = new TextEncoder();

function partCodeOf(err: unknown): string | null {
  let e: unknown = err;
  for (let i = 0; i < 6 && e; i++) {
    if (e instanceof ExtractorPartError)
      return CODE_RE.test(e.code) ? e.code : 'bad_request';
    e = e instanceof Error ? e.cause : null;
  }
  return null;
}

function isTimeout(err: unknown): boolean {
  let e: unknown = err;
  for (let i = 0; i < 6 && e; i++) {
    if (
      e instanceof Error &&
      (e.name === 'TimeoutError' || e.name === 'AbortError')
    )
      return true;
    e = e instanceof Error ? e.cause : null;
  }
  return false;
}

type Piece = Uint8Array | ExtractorFilePart;

/** The multipart pieces in order and the body's exact length. */
function multipart(
  boundary: string,
  fields: [string, string][],
  files: [string, ExtractorFilePart][]
): { pieces: Piece[]; length: number } {
  const pieces: Piece[] = [];
  let length = 0;
  const text = (s: string) => {
    const b = enc.encode(s);
    pieces.push(b);
    length += b.byteLength;
  };
  for (const [name, value] of fields)
    text(
      `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
    );
  for (const [name, part] of files) {
    text(
      `--${boundary}\r\ncontent-disposition: form-data; name="${name}"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`
    );
    pieces.push(part);
    length += part.size;
    text('\r\n');
  }
  text(`--${boundary}--\r\n`);
  return { pieces, length };
}

/** The pieces as one stream, reading each file part only when reached. */
function bodyStream(pieces: Piece[]): ReadableStream<Uint8Array> {
  async function* gen(): AsyncGenerator<Uint8Array> {
    for (const piece of pieces) {
      if (piece instanceof Uint8Array) {
        yield piece;
        continue;
      }
      const reader = (await piece.open()).getReader();
      let sent = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          sent += value.byteLength;
          if (sent > piece.size)
            throw new ExtractorPartError('staged_size_mismatch');
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
      if (sent !== piece.size)
        throw new ExtractorPartError('staged_size_mismatch');
    }
  }
  const it = gen();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await it.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      await it.return(undefined);
    },
  });
}

async function readErrorCode(res: Response): Promise<string> {
  let text = '';
  try {
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > ERROR_BODY_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return 'bad_response';
        }
        chunks.push(value);
      }
      text = Buffer.concat(chunks).toString('utf8');
    }
    const body = JSON.parse(text) as unknown;
    const code =
      body && typeof body === 'object'
        ? (body as { error?: unknown }).error
        : null;
    return typeof code === 'string' && SIDECAR_CODES.has(code)
      ? code
      : 'bad_response';
  } catch {
    return 'bad_response';
  }
}

/**
 * Sends the staged files to the sidecar and streams its zip to
 * `<tmpdir>/wa-history-<random>/extract.zip`. Never throws. On success
 * the caller owns `dir` and must remove it; on failure it is gone.
 */
export async function extractHistory(
  req: ExtractRequest,
  opts: {
    config: ExtractorConfig;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }
): Promise<ExtractOutcome> {
  if (
    !(WA_HISTORY_SOURCES as readonly string[]).includes(req.source) ||
    !/^\d{6,15}$/.test(req.phone)
  )
    return { ok: false, code: 'bad_request' };
  const key = req.key ?? null;
  const keyFile = req.keyFile ?? null;
  if (req.source === 'android_plain') {
    if (key !== null || keyFile) return { ok: false, code: 'bad_request' };
  } else {
    if (key !== null && keyFile) return { ok: false, code: 'bad_request' };
    if (key === null && !keyFile) return { ok: false, code: 'key_required' };
    if (key !== null && !/^[0-9a-fA-F]{64}$/.test(key))
      return { ok: false, code: 'bad_key' };
  }

  const fields: [string, string][] = [
    ['source', req.source],
    ['phone', req.phone],
  ];
  if (key !== null) fields.push(['key', key]);
  const files: [string, ExtractorFilePart][] = [['backup', req.backup]];
  if (keyFile) files.push(['key_file', keyFile]);
  if (req.waDb) files.push(['wa_db', req.waDb]);
  if (req.media) files.push(['media', req.media]);
  const boundary = `----wa-history-${randomBytes(16).toString('hex')}`;
  const { pieces, length } = multipart(boundary, fields, files);

  const doFetch = opts.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? EXTRACTOR_TIMEOUT_MS);
  let res: Response;
  try {
    res = await doFetch(`${opts.config.url}/extract`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.config.token}`,
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(length),
      },
      body: bodyStream(pieces),
      duplex: 'half',
      redirect: 'error',
      cache: 'no-store',
      signal,
    } as RequestInit);
  } catch (err) {
    return {
      ok: false,
      code: partCodeOf(err) ?? (isTimeout(err) ? 'timeout' : 'unreachable'),
    };
  }
  if (!res.ok) return { ok: false, code: await readErrorCode(res) };
  const type = res.headers.get('content-type') ?? '';
  if (!res.body || !/zip/i.test(type)) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, code: 'bad_response' };
  }

  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), 'wa-history-'));
    await chmod(dir, 0o700);
    const zipPath = join(dir, 'extract.zip');
    let size = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.byteLength;
        if (size > EXTRACTOR_RESPONSE_MAX_BYTES)
          cb(new ExtractorPartError('bad_response'));
        else cb(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(res.body as unknown as NodeWebReadableStream),
      cap,
      createWriteStream(zipPath, { flags: 'wx', mode: 0o600 })
    );
    return { ok: true, dir, zipPath };
  } catch (err) {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, code: isTimeout(err) ? 'timeout' : 'bad_response' };
  }
}
