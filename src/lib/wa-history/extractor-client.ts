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
 *
 * Disk: the client writes only under WA_HISTORY_WORK_DIR (default
 * `os.tmpdir()`, which on a self-host is the root disk that also holds
 * Postgres and Storage). Before the sidecar is contacted it checks the
 * directory is usable and that its volume has room for an estimate of the
 * answer (`extractorAnswerBound`) plus WA_HISTORY_DISK_RESERVE_BYTES, else
 * `no_disk_space`: an early refusal only, since the sidecar stores media
 * uncompressed and the answer can outgrow the staged media zip. The
 * answer's declared Content-Length decides: above
 * EXTRACTOR_RESPONSE_MAX_BYTES it is `bad_response`, without room for it
 * plus the reserve `no_disk_space` (both before anything is written), and
 * the stream is cut off at it. An answer without one is cut off at the
 * estimate. Temp directories a restart left behind are swept here and by
 * housekeeping.
 */
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdtemp,
  readdir,
  rm,
  stat,
  statfs,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';

import { isPrivateHost } from '@/lib/conversion/client';

/**
 * Upper bound for one extraction: the sidecar's own limits are 15 minutes
 * to receive the upload (WA_EXTRACTOR_UPLOAD_SECONDS) and 20 to process it
 * (WA_EXTRACTOR_DEADLINE_SECONDS), so this must stay above their sum or the
 * client gives up on a job the sidecar is still allowed to finish.
 */
export const EXTRACTOR_TIMEOUT_MS = 40 * 60_000;
/** The answer zip: media (4 GiB) + chat.json (512 MiB) + slack. */
export const EXTRACTOR_RESPONSE_MAX_BYTES = 6 * 1024 ** 3;
const ERROR_BODY_MAX_BYTES = 4 * 1024;
/** Over the media part: chat.json (512 MiB), calls.json, zip overhead. */
export const EXTRACTOR_ANSWER_ALLOWANCE_BYTES = 768 * 1024 ** 2;
/** Free space left on the work volume after the largest possible answer. */
export const WA_HISTORY_DISK_RESERVE_DEFAULT_BYTES = 2 * 1024 ** 3;
/** The client's own temp directories under the work directory. */
export const WA_HISTORY_TEMP_PREFIX = 'wa-history-';
/** Older than any import can run (a running one is failed as stale after 6 hours at most). */
export const WA_HISTORY_TEMP_MAX_AGE_MS = 6 * 60 * 60_000;

type Env = Record<string, string | undefined>;

/** WA_HISTORY_WORK_DIR, else `os.tmpdir()`; null when set but not absolute. */
export function waHistoryWorkDir(env: Env = process.env): string | null {
  const dir = env.WA_HISTORY_WORK_DIR?.trim();
  if (!dir) return tmpdir();
  return isAbsolute(dir) ? dir : null;
}

/** WA_HISTORY_DISK_RESERVE_BYTES; malformed or negative = the default. */
export function waHistoryDiskReserveBytes(env: Env = process.env): number {
  const raw = env.WA_HISTORY_DISK_RESERVE_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return WA_HISTORY_DISK_RESERVE_DEFAULT_BYTES;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : WA_HISTORY_DISK_RESERVE_DEFAULT_BYTES;
}

/**
 * An estimate of the answer, for the check before the sidecar is called:
 * the staged media part plus the JSON files, capped at
 * EXTRACTOR_RESPONSE_MAX_BYTES. Not an upper bound: the sidecar stores
 * media uncompressed (ZIP_STORED) and accepts a media zip of up to 4 GiB
 * uncompressed, so a well-compressed staged zip yields a larger answer.
 * The answer's own Content-Length replaces it once the sidecar answers.
 */
export function extractorAnswerBound(
  req: Pick<ExtractRequest, 'media'>,
  allowance = EXTRACTOR_ANSWER_ALLOWANCE_BYTES
): number {
  return Math.min(
    (req.media?.size ?? 0) + allowance,
    EXTRACTOR_RESPONSE_MAX_BYTES
  );
}

export interface WaHistoryTempSweep {
  removed: number;
  /** Entries that could not be checked or removed (a failed listing is 1). */
  failed: number;
}

/**
 * Removes this client's temp directories (`wa-history-*`) directly under
 * the work directory whose mtime is older than six hours: what a restart
 * mid-import left behind. Directories only, by `lstat` (a symlink is never
 * followed); any other name is never touched. Never throws.
 */
export async function sweepStaleWaHistoryTempDirs(
  opts: { env?: Env; now?: number } = {}
): Promise<WaHistoryTempSweep> {
  const out: WaHistoryTempSweep = { removed: 0, failed: 0 };
  const dir = waHistoryWorkDir(opts.env);
  if (!dir) return { removed: 0, failed: 1 };
  const cutoff = (opts.now ?? Date.now()) - WA_HISTORY_TEMP_MAX_AGE_MS;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { removed: 0, failed: 1 };
  }
  for (const name of names) {
    if (!name.startsWith(WA_HISTORY_TEMP_PREFIX)) continue;
    const path = join(dir, name);
    try {
      const st = await lstat(path);
      if (!st.isDirectory() || st.mtimeMs >= cutoff) continue;
      await rm(path, { recursive: true, force: true });
      out.removed++;
    } catch {
      out.failed++;
    }
  }
  return out;
}

/** An existing, writable directory (checked before the sidecar is called). */
async function usableDir(dir: string): Promise<boolean> {
  try {
    if (!(await stat(dir)).isDirectory()) return false;
    await access(dir, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export type StatfsImpl = (path: string) => Promise<{
  bavail: number;
  bsize: number;
}>;

/** Whether `dir`'s volume has `bytes` plus the reserve free; false if unknown. */
async function hasRoom(
  dir: string,
  bytes: number,
  statfsImpl: StatfsImpl = statfs
): Promise<boolean> {
  try {
    const fsStats = await statfsImpl(dir);
    const available = Number(fsStats.bavail) * Number(fsStats.bsize);
    return available >= bytes + waHistoryDiskReserveBytes();
  } catch {
    return false;
  }
}

/** A Content-Length header's value: digits only, a safe integer; else null. */
function declaredLength(header: string | null): number | null {
  const raw = header?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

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
       *  staged_size_mismatch, no_disk_space. Always `^[a-z_]{1,40}$`. */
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
 * `<work dir>/wa-history-<random>/extract.zip`. Never throws. On success
 * the caller owns `dir` and must remove it; on failure it is gone.
 */
export async function extractHistory(
  req: ExtractRequest,
  opts: {
    config: ExtractorConfig;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    /** Ends the call (the upload or the answer's download) when aborted. */
    signal?: AbortSignal;
    /** Tests only: a simulated volume, and a smaller answer allowance. */
    statfsImpl?: StatfsImpl;
    answerAllowanceBytes?: number;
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

  // Disk, before the sidecar is contacted: a usable work directory, then
  // room for the estimated answer plus the reserve (an early refusal; the
  // answer's declared size is checked again below).
  const workDir = waHistoryWorkDir();
  if (!workDir || !(await usableDir(workDir)))
    return { ok: false, code: 'no_disk_space' };
  await sweepStaleWaHistoryTempDirs();
  const estimate = extractorAnswerBound(req, opts.answerAllowanceBytes);
  if (!(await hasRoom(workDir, estimate, opts.statfsImpl)))
    return { ok: false, code: 'no_disk_space' };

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
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? EXTRACTOR_TIMEOUT_MS);
  const signal = opts.signal
    ? AbortSignal.any([timeout, opts.signal])
    : timeout;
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

  // The declared size decides, before anything is written: the sidecar
  // always sends it with its zip. Without one, the estimate stays the cap.
  let cutoff = estimate;
  const declared = declaredLength(res.headers.get('content-length'));
  if (declared !== null) {
    let refusal: string | null = null;
    if (declared > EXTRACTOR_RESPONSE_MAX_BYTES) refusal = 'bad_response';
    else if (!(await hasRoom(workDir, declared, opts.statfsImpl)))
      refusal = 'no_disk_space';
    if (refusal) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, code: refusal };
    }
    cutoff = declared;
  }

  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(workDir, WA_HISTORY_TEMP_PREFIX));
    await chmod(dir, 0o700);
    const zipPath = join(dir, 'extract.zip');
    let size = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.byteLength;
        if (size > cutoff) cb(new ExtractorPartError('bad_response'));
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
