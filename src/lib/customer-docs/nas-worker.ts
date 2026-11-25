// Customer documents NAS copier. Claims pending `customer_documents`
// rows over PostgREST, downloads each file and writes it to
// `<NAS root>/<ref>/<file name>` on the Synology share.
//
// It runs as its own systemd service (scripts/customer-docs-worker.mjs,
// scripts/systemd/wacrm-customer-docs.service), never inside the Next.js
// app: the share is a `hard` CIFS mount, so a NAS outage blocks file I/O,
// and that must never stall the app.
//
// Node loads this file directly with type stripping, and
// scripts/customer-docs-worker.mjs resolves `@/` and extensionless
// relative imports for it. So this file and everything it imports, all
// the way down, may import only `node:` built-ins and other such src
// files (no npm package: the worker's sandbox need not see
// node_modules), and may use only erasable TypeScript: no enums,
// namespaces or parameter properties. worker-start.test.ts starts it.
//
// Logging rule: ids and refs only. Never a URL (a storage URL is a
// bearer link), file contents, the service key or a customer's file
// name — which is why fs errors are described by syscall and code, not
// by their message (that carries the path).

import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { isIP } from 'node:net';
import {
  copyFile,
  link,
  mkdir,
  readFile,
  readdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { BodyTooLargeError } from '@/lib/media/capped-body';
import {
  encodedObjectPath,
  parseOwnObjectUrl,
  type OwnObjectRef,
} from '@/lib/media/own-object';
import {
  isPrivateOrReservedIp,
  safeFetch,
  UnsafeUrlError,
} from '@/lib/webhooks/ssrf';

export const MARKER_FILE = '.wacrm-customer-docs';
export const INCOMING_DIR = '.incoming';
export const BATCH_SIZE = 10;
export const MAX_BYTES = 100 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 60_000;
export const RPC_TIMEOUT_MS = 30_000;
export const MAX_NAME_BYTES = 200;
const MAX_COLLISIONS = 1000;
// Names tried when another writer takes the chosen one first.
const MAX_PUBLISH_TRIES = 50;
// Same-size files in the ref folder hashed before writing a copy.
const MAX_ADOPT_HASHES = 10;

const REF_RE = /^TC-[0-9]{6,}$/;
// A row id becomes a path segment of the part file: never let it walk.
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

// ---------------------------------------------------------------- types

export type DocKind = 'document' | 'image';

export type ClaimedDoc = {
  id: string;
  folder_id: string;
  ref: string;
  kind: DocKind;
  mime: string | null;
  original_name: string | null;
  caption: string | null;
  /** A customer's document (178): its stored link, and no storage pair. */
  media_url: string | null;
  received_at: string;
  attempts: number;
  /**
   * The claim's token, handed back to settle exactly as received: the
   * JSON string carries microseconds, which a Date round trip drops, and
   * settle compares it for equality (STALE_CLAIM otherwise).
   */
  claimed_at: string;
  /**
   * A staff upload or case build (180): a private Storage object, with
   * `media_url` NULL. Always 'case-files' by 180's CHECK, re-checked
   * before the service key goes anywhere near it.
   */
  storage_bucket: string | null;
  storage_path: string | null;
};

export type WorkerConfig = {
  baseUrl: string;
  serviceKey: string;
  nasRoot: string;
  nasMount: string;
  timeZone: string;
  pollSeconds: number;
  batchSize: number;
};

export type Outcome = 'stored' | 'duplicate' | 'retry' | 'failed';

export type Rpc = (
  name: string,
  args: Record<string, unknown>
) => Promise<unknown>;

export type Downloaded =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; outcome: 'retry' | 'failed'; error: string };

/** A row's media link; `docId` is the row, whose account decides. */
export type Download = (mediaUrl: string, docId: string) => Promise<Downloaded>;

/** The account a row belongs to, null when there is no such row. */
export type AccountOf = (docId: string) => Promise<string | null>;

/** A private Storage object, fetched with the service key. */
export type StorageDownload = (
  bucket: string | null,
  path: string | null
) => Promise<Downloaded>;

/** The file system calls the worker makes; tests may swap them. */
export type FsOps = {
  stat: (path: string) => Promise<{ size: number }>;
  mkdir: (path: string, opts?: { recursive?: boolean }) => Promise<unknown>;
  readdir: (path: string) => Promise<string[]>;
  readFile: (path: string) => Promise<Uint8Array>;
  writeFile: (path: string, data: Uint8Array | string) => Promise<void>;
  link: (existingPath: string, newPath: string) => Promise<void>;
  copyFile: (from: string, to: string, mode: number) => Promise<void>;
  unlink: (path: string) => Promise<void>;
};

export const nodeFs: FsOps = {
  stat,
  mkdir,
  readdir: (path) => readdir(path),
  readFile: (path) => readFile(path),
  writeFile,
  link,
  copyFile,
  unlink,
};

export function readProcMountInfo(): Promise<string> {
  return readFile('/proc/self/mountinfo', 'utf8');
}

// --------------------------------------------------------------- config

type Env = Record<string, string | undefined>;

export function loadConfig(
  env: Env
): { config: WorkerConfig } | { error: string } {
  const base = (env.SUPABASE_INTERNAL_URL || env.NEXT_PUBLIC_SUPABASE_URL || '')
    .trim()
    .replace(/(?<!\/)\/+$/, '');
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const rootRaw = (env.CUSTOMER_DOCS_NAS_ROOT || '').trim();
  const mountRaw = (env.CUSTOMER_DOCS_NAS_MOUNT || '').trim();

  const missing: string[] = [];
  if (!base)
    missing.push('SUPABASE_INTERNAL_URL (or NEXT_PUBLIC_SUPABASE_URL)');
  if (!key) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!rootRaw) missing.push('CUSTOMER_DOCS_NAS_ROOT');
  if (!mountRaw) missing.push('CUSTOMER_DOCS_NAS_MOUNT');
  if (missing.length) {
    return { error: `missing configuration: ${missing.join(', ')}` };
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(base);
  } catch {
    return { error: 'invalid configuration: Supabase URL is not a URL' };
  }
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    return { error: 'invalid configuration: Supabase URL must be http(s)' };
  }
  if (!isAbsolute(rootRaw) || !isAbsolute(mountRaw)) {
    return {
      error:
        'invalid configuration: CUSTOMER_DOCS_NAS_ROOT and CUSTOMER_DOCS_NAS_MOUNT must be absolute paths',
    };
  }
  const nasMount = resolve(mountRaw);
  const nasRoot = resolve(rootRaw);
  const rel = relative(nasMount, nasRoot);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return {
      error:
        'invalid configuration: CUSTOMER_DOCS_NAS_ROOT must lie inside CUSTOMER_DOCS_NAS_MOUNT',
    };
  }

  const timeZone = (env.CUSTOMER_DOCS_TIME_ZONE || '').trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    return {
      error:
        'invalid configuration: CUSTOMER_DOCS_TIME_ZONE is not a time zone',
    };
  }

  const pollRaw = (env.CUSTOMER_DOCS_POLL_SECONDS || '').trim();
  const pollSeconds = pollRaw ? Number(pollRaw) : 20;
  if (!Number.isFinite(pollSeconds) || pollSeconds < 1 || pollSeconds > 3600) {
    return {
      error:
        'invalid configuration: CUSTOMER_DOCS_POLL_SECONDS must be 1 to 3600',
    };
  }

  return {
    config: {
      baseUrl: base,
      serviceKey: key,
      nasRoot,
      nasMount,
      timeZone,
      pollSeconds,
      batchSize: BATCH_SIZE,
    },
  };
}

// ----------------------------------------------------------- mountinfo

/** `\040` and friends: mountinfo escapes space, tab, newline, backslash. */
function decodeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_m, oct: string) =>
    String.fromCharCode(parseInt(oct, 8))
  );
}

/** Mount points listed in /proc/self/mountinfo text (the 5th field). */
export function parseMountPoints(text: string): string[] {
  const points: string[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(' ');
    if (fields.length < 5) continue;
    points.push(decodeMountField(fields[4]));
  }
  return points;
}

export type NasState = { ready: true } | { ready: false; reason: string };

/**
 * Ready means the share is mounted and the root carries the marker.
 * With the mount present, a missing root or marker is created; with it
 * absent nothing is created, because the mount point directory is then
 * on local disk.
 *
 * This is the only place the root is ever created. With `create: false`
 * (the re-check before each row) a missing marker is simply not ready:
 * the mount may have dropped since the batch began.
 */
export async function checkNas(
  config: Pick<WorkerConfig, 'nasMount' | 'nasRoot'>,
  fs: FsOps,
  readMountInfo: () => Promise<string>,
  create = true
): Promise<NasState> {
  let info: string;
  try {
    info = await readMountInfo();
  } catch (e) {
    return {
      ready: false,
      reason: `cannot read mountinfo (${describeError(e)})`,
    };
  }
  if (!parseMountPoints(info).includes(config.nasMount)) {
    return { ready: false, reason: 'NAS share is not mounted' };
  }
  const marker = join(config.nasRoot, MARKER_FILE);
  try {
    await fs.stat(marker);
    return { ready: true };
  } catch (e) {
    if (errCode(e) !== 'ENOENT') {
      return {
        ready: false,
        reason: `NAS root not reachable (${describeError(e)})`,
      };
    }
  }
  if (!create) return { ready: false, reason: 'NAS root marker is missing' };
  try {
    await fs.mkdir(config.nasRoot, { recursive: true });
    await fs.writeFile(marker, 'wacrm customer documents root\n');
    return { ready: true };
  } catch (e) {
    return {
      ready: false,
      reason: `cannot create NAS root (${describeError(e)})`,
    };
  }
}

// ----------------------------------------------------------- file names

const MIME_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/tiff': 'tif',
  'image/bmp': 'bmp',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':
    'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/rtf': 'rtf',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/x-rar-compressed': 'rar',
  'application/vnd.rar': 'rar',
  'application/x-7z-compressed': '7z',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'video/mp4': 'mp4',
};

/** `name.ext` → [name, ext]; a leading dot or a non-word suffix is no extension. */
function splitExtension(name: string): [string, string | null] {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return [name, null];
  const ext = name.slice(dot + 1);
  if (!/^[A-Za-z0-9]{1,10}$/.test(ext)) return [name, null];
  return [name.slice(0, dot), ext.toLowerCase()];
}

export function extensionFor(
  originalName: string | null,
  mime: string | null
): string {
  if (originalName) {
    const [, ext] = splitExtension(originalName.trim());
    if (ext) return ext;
  }
  const type = (mime || '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[type] ?? 'bin';
}

/**
 * A safe file name part. Whitespace (newlines included) collapses to one
 * space, other control characters and bidi overrides go, the characters
 * Windows/SMB refuse become '-', and spaces and dots are trimmed at both
 * ends. Any script is kept.
 */
export function sanitizeBase(raw: string, fallback: string): string {
  const s = raw
    .replace(/\s+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/ {2,}/g, ' ')
    .replace(/^[ .]+|(?<![ .])[ .]+$/g, '');
  return s || fallback;
}

/** Cut `s` at a code point boundary to at most `maxBytes` UTF-8 bytes. */
function cutToBytes(s: string, maxBytes: number): string {
  let out = '';
  let used = 0;
  for (const cp of s) {
    const n = Buffer.byteLength(cp, 'utf8');
    if (used + n > maxBytes) break;
    out += cp;
    used += n;
  }
  return out;
}

/** `YYYY-MM-DD HHmm` of an instant in a time zone, 24-hour. */
export function stampFor(receivedAt: string, timeZone: string): string {
  const date = new Date(receivedAt);
  if (Number.isNaN(date.getTime())) throw new Error('invalid received_at');
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}${get('minute')}`;
}

export function fileNameFor(
  doc: Pick<
    ClaimedDoc,
    'kind' | 'mime' | 'original_name' | 'caption' | 'received_at'
  >,
  timeZone: string
): string {
  const ext = extensionFor(doc.original_name, doc.mime);
  let base: string;
  if (doc.kind === 'image') {
    const firstLine = (doc.caption || '').trim().split(/\r\n|\r|\n/)[0];
    base = sanitizeBase(firstLine, 'photo');
  } else {
    const [nameBase] = splitExtension((doc.original_name || '').trim());
    base = sanitizeBase(nameBase, '');
    if (!base) base = sanitizeBase(doc.caption || '', 'document');
  }
  const prefix = `${stampFor(doc.received_at, timeZone)} `;
  const budget =
    MAX_NAME_BYTES -
    Buffer.byteLength(prefix, 'utf8') -
    Buffer.byteLength(`.${ext}`, 'utf8');
  if (Buffer.byteLength(base, 'utf8') > budget) {
    base = cutToBytes(base, budget).replace(/(?<![ .])[ .]+$/, '');
  }
  return `${prefix}${base}.${ext}`;
}

// ------------------------------------------------------------ download

const MAX_REDIRECTS = 3;

/**
 * An external download hop: https, and not a name or IP literal that
 * points into a private network. The early check only: `safeFetch` vets
 * the address the socket connects to, so a public name that resolves to
 * a private address is refused too.
 */
export function isSafeExternalUrl(u: URL): boolean {
  if (u.protocol !== 'https:') return false;
  let host = u.hostname.toLowerCase().replace(/(?<!\.)\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return false;
  if (isIP(host)) return !isPrivateOrReservedIp(host);
  return !(
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  );
}

/** The one bucket a media link may name. */
const MEDIA_BUCKET = 'chat-media';

/**
 * What a stored media URL names: an object of ours in chat-media
 * (`parseOwnObjectUrl`: matched on the path, since the public origin
 * changes with the tunnel and may sit under a prefix, and the host is
 * never contacted), or a file at a safe external https URL. Any other
 * Storage path (a private bucket, a signed link, an object outside an
 * account's folder) is refused.
 */
export function resolveMediaUrl(
  mediaUrl: string
):
  | { ok: true; own: OwnObjectRef }
  | { ok: true; own: null; url: string }
  | { ok: false } {
  const own = parseOwnObjectUrl(mediaUrl);
  if (own) {
    return own.bucket === MEDIA_BUCKET ? { ok: true, own } : { ok: false };
  }
  let u: URL;
  try {
    u = new URL(mediaUrl);
  } catch {
    return { ok: false };
  }
  if (u.pathname.includes('/storage/v1/object/')) return { ok: false };
  if (!isSafeExternalUrl(u)) return { ok: false };
  return { ok: true, own: null, url: u.toString() };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const UNSUPPORTED_URL: Downloaded = {
  ok: false,
  outcome: 'failed',
  error: 'unsupported media URL',
};
const TOO_LARGE: Downloaded = {
  ok: false,
  outcome: 'failed',
  error: 'too large',
};

/**
 * Reads the row's account over PostgREST (178 lets the service role
 * SELECT it). Throws when it cannot be read; the message carries no URL.
 */
export function makeAccountOf(opts: {
  baseUrl: string;
  serviceKey: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): AccountOf {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl.replace(/(?<!\/)\/+$/, '');
  return async (docId) => {
    if (!ID_RE.test(docId)) return null;
    const res = await fetchImpl(
      `${base}/rest/v1/customer_documents?select=account_id&id=eq.${docId}`,
      {
        headers: serviceHeaders(opts.serviceKey),
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? RPC_TIMEOUT_MS),
      }
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const rows = (await res.json()) as { account_id?: unknown }[];
    if (!Array.isArray(rows)) throw new Error('not a row list');
    const account = rows[0]?.account_id;
    return typeof account === 'string' ? account : null;
  };
}

/**
 * Downloads what a row's media link names.
 *
 * Our own chat-media object is read from the configured base with the
 * service key, which opens every account's files. So the row's account
 * is looked up first and the object must be in that account's folder:
 * the link alone (it came in with a message) never decides.
 *
 * Anything else is a gateway's link: no credentials, and every hop goes
 * through `externalFetch`, by default the app's SSRF guard. That is an
 * option of its own so that a stub for our own requests can't weaken it.
 */
export function makeDownload(opts: {
  baseUrl: string;
  serviceKey: string;
  /** Default: `makeAccountOf` on the same base, key and `fetchImpl`. */
  accountOf?: AccountOf;
  /** Our own Supabase only. */
  fetchImpl?: FetchLike;
  externalFetch?: FetchLike;
  maxBytes?: number;
  timeoutMs?: number;
}): Download {
  const maxBytes = opts.maxBytes ?? MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const accountOf = opts.accountOf ?? makeAccountOf(opts);
  const externalFetch: FetchLike =
    opts.externalFetch ??
    ((url, init) => safeFetch(url, init, { maxDecodedBytes: maxBytes }));
  const base = opts.baseUrl.replace(/(?<!\/)\/+$/, '');

  const downloadOwn = async (
    ref: OwnObjectRef,
    docId: string
  ): Promise<Downloaded> => {
    let account: string | null;
    try {
      account = await accountOf(docId);
    } catch (e) {
      return {
        ok: false,
        outcome: 'retry',
        error: `account lookup: ${describeError(e)}`,
      };
    }
    if (account !== ref.accountId) {
      return {
        ok: false,
        outcome: 'failed',
        error: 'media of another account',
      };
    }
    return fetchStorageObject(
      `${base}/storage/v1/object/authenticated/${encodedObjectPath(ref)}`,
      opts
    );
  };

  return async (mediaUrl, docId) => {
    const target = resolveMediaUrl(mediaUrl);
    if (!target.ok) return UNSUPPORTED_URL;
    if (target.own) return downloadOwn(target.own, docId);
    // Redirects are followed by hand so every hop is checked.
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      let url = target.url;
      let res: Response;
      for (let hops = 0; ; hops++) {
        res = await externalFetch(url, { redirect: 'manual', signal });
        if (!REDIRECT_STATUSES.has(res.status)) break;
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get('location');
        if (hops >= MAX_REDIRECTS || !location) return UNSUPPORTED_URL;
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return UNSUPPORTED_URL;
        }
        if (!isSafeExternalUrl(next)) return UNSUPPORTED_URL;
        url = next.toString();
      }
      return await readBody(res, maxBytes);
    } catch (e) {
      return downloadFailure(e);
    }
  };
}

/** A final (non-redirect) response's bytes, streamed under the cap. */
async function readBody(res: Response, maxBytes: number): Promise<Downloaded> {
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return {
      ok: false,
      outcome: 'retry',
      error: `download HTTP ${res.status}`,
    };
  }
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return TOO_LARGE;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return TOO_LARGE;
      }
      chunks.push(value);
    }
  }
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

function serviceHeaders(serviceKey: string): Record<string, string> {
  return { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
}

/**
 * The one request that sends the service key to Storage. Its callers
 * build the URL from the configured base and a checked object. Never
 * follows a redirect (a redirect would carry nothing, but its target is
 * not ours to trust either).
 */
async function fetchStorageObject(
  url: string,
  opts: {
    serviceKey: string;
    fetchImpl?: FetchLike;
    maxBytes?: number;
    timeoutMs?: number;
  }
): Promise<Downloaded> {
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      headers: {
        ...serviceHeaders(opts.serviceKey),
        // The stored bytes: fetch would undo a compressed body and leave
        // its length wrong.
        'Accept-Encoding': 'identity',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS),
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        outcome: 'failed',
        error: 'storage redirect refused',
      };
    }
    return await readBody(res, opts.maxBytes ?? MAX_BYTES);
  } catch (e) {
    return downloadFailure(e);
  }
}

/** The one bucket a storage pair may name (migration 180). */
export const CASE_FILES_BUCKET = 'case-files';

/**
 * The object URL for a claimed storage pair, or null when the pair is
 * not one the service key may be sent to: the bucket must be exactly
 * 'case-files' and the path must pass 180's CHECK (not blank, no
 * leading '/', no '..' segment). Each segment is URL-encoded, so a '?',
 * '#' or '%' in a name stays part of the object name.
 */
export function storageObjectUrl(
  baseUrl: string,
  bucket: string | null,
  path: string | null
): string | null {
  if (bucket !== CASE_FILES_BUCKET) return null;
  if (typeof path !== 'string') return null;
  if (/^\s*$/.test(path) || path.startsWith('/')) return null;
  if (/(^|\/)\.\.(\/|$)/.test(path)) return null;
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return `${baseUrl.replace(/(?<!\/)\/+$/, '')}/storage/v1/object/${bucket}/${encoded}`;
}

/** Downloads a staff upload or case build (`storageObjectUrl` only). */
export function makeStorageDownload(opts: {
  baseUrl: string;
  serviceKey: string;
  fetchImpl?: FetchLike;
  maxBytes?: number;
  timeoutMs?: number;
}): StorageDownload {
  return async (bucket, path) => {
    const url = storageObjectUrl(opts.baseUrl, bucket, path);
    if (url === null) {
      return {
        ok: false,
        outcome: 'failed',
        error: 'unsupported storage location',
      };
    }
    return fetchStorageObject(url, opts);
  };
}

function downloadFailure(e: unknown): Downloaded {
  if (e instanceof UnsafeUrlError) return UNSUPPORTED_URL;
  if (e instanceof BodyTooLargeError) return TOO_LARGE;
  return { ok: false, outcome: 'retry', error: describeDownloadError(e) };
}

function describeDownloadError(e: unknown): string {
  const name = (e as { name?: unknown })?.name;
  if (name === 'TimeoutError' || name === 'AbortError')
    return 'download timed out';
  // safeFetch's errors carry the code themselves, fetch's on the cause.
  const code =
    errCode(e) ?? errCode((e as { cause?: unknown } | undefined)?.cause);
  if (code) return `download failed (${code})`;
  return 'download failed';
}

// ------------------------------------------------------------------ rpc

export function makeRpc(opts: {
  baseUrl: string;
  serviceKey: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): Rpc {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl.replace(/(?<!\/)\/+$/, '');
  return async (name, args) => {
    const res = await fetchImpl(`${base}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: {
        apikey: opts.serviceKey,
        Authorization: `Bearer ${opts.serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(opts.timeoutMs ?? RPC_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = '';
      let hint: string | undefined;
      try {
        const body = JSON.parse(text) as { message?: unknown; hint?: unknown };
        if (typeof body.hint === 'string' && body.hint !== '') hint = body.hint;
        detail = [body.message, body.hint]
          .filter((v): v is string => typeof v === 'string' && v !== '')
          .join(' / ');
      } catch {
        // not JSON: the status alone
      }
      const err = new Error(
        `${name}: HTTP ${res.status}${detail ? ` ${detail}` : ''}`.slice(0, 300)
      ) as Error & { status: number; hint?: string };
      err.status = res.status;
      err.hint = hint;
      throw err;
    }
    return text ? JSON.parse(text) : null;
  };
}

// -------------------------------------------------------------- writing

function errCode(e: unknown): string | undefined {
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Short, path-free description: fs messages carry the customer's file name. */
export function describeError(e: unknown): string {
  const code = errCode(e);
  if (code) {
    const syscall = (e as { syscall?: unknown }).syscall;
    return typeof syscall === 'string' ? `${syscall} ${code}` : code;
  }
  if (e instanceof Error) return e.message.slice(0, 200);
  return 'unknown error';
}

async function exists(fs: FsOps, path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch (e) {
    if (errCode(e) === 'ENOENT') return false;
    throw e;
  }
}

/** `name.ext`, else `name (2).ext`, `(3)`, …: the first that does not exist. */
export async function pickFreeName(
  fs: FsOps,
  folder: string,
  fileName: string
): Promise<string> {
  const dot = fileName.lastIndexOf('.');
  const stem = fileName.slice(0, dot);
  const ext = fileName.slice(dot);
  for (let n = 1; n <= MAX_COLLISIONS; n++) {
    const candidate = n === 1 ? fileName : `${stem} (${n})${ext}`;
    if (!(await exists(fs, join(folder, candidate)))) return candidate;
  }
  throw new Error('no free file name');
}

type WriteResult =
  | { ok: true; name: string }
  | { ok: false; outcome: 'retry' | 'failed' | 'not_ready'; error: string };

/**
 * A directory directly under the root, never recursively: if the share
 * dropped after the readiness check, a recursive mkdir would rebuild the
 * root on local disk (later hidden by the remount). False when the root
 * itself is gone (ENOENT); an existing directory is fine.
 */
async function mkdirUnderRoot(fs: FsOps, path: string): Promise<boolean> {
  try {
    await fs.mkdir(path);
    return true;
  } catch (e) {
    const code = errCode(e);
    if (code === 'EEXIST') return true;
    if (code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * A file already in the folder with exactly these bytes, named `fileName`
 * or its ` (n)` variant: what an earlier attempt published before its
 * settle was lost. Size first, then at most MAX_ADOPT_HASHES reads. A
 * candidate that cannot be read (gone, or locked by a person over SMB) is
 * just not adopted.
 */
async function findIdentical(
  fs: FsOps,
  folder: string,
  fileName: string,
  bytes: Uint8Array,
  sha256: string
): Promise<string | null> {
  const dot = fileName.lastIndexOf('.');
  const stem = fileName.slice(0, dot);
  const ext = fileName.slice(dot);
  const suffixOf = (name: string): number | null => {
    if (name === fileName) return 1;
    const head = `${stem} (`;
    const tail = `)${ext}`;
    if (!name.startsWith(head) || !name.endsWith(tail)) return null;
    const n = name.slice(head.length, name.length - tail.length);
    return /^[0-9]{1,6}$/.test(n) ? Number(n) : null;
  };
  const candidates = (await fs.readdir(folder))
    .map((name) => ({ name, n: suffixOf(name) }))
    .filter((c): c is { name: string; n: number } => c.n !== null)
    .sort((a, b) => a.n - b.n);
  let hashed = 0;
  for (const { name } of candidates) {
    if (hashed >= MAX_ADOPT_HASHES) break;
    const path = join(folder, name);
    try {
      if ((await fs.stat(path)).size !== bytes.byteLength) continue;
      hashed++;
      const theirs = await fs.readFile(path);
      if (createHash('sha256').update(theirs).digest('hex') === sha256) {
        return name;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function linkUnsupported(e: unknown): boolean {
  const code = errCode(e);
  return (
    code === 'EPERM' ||
    code === 'ENOTSUP' ||
    code === 'EOPNOTSUPP' ||
    code === 'ENOSYS' ||
    code === 'EXDEV'
  );
}

/**
 * Put the part file at `dest` with an operation that fails (EEXIST) when
 * `dest` exists. `rename` would replace it: a file a person dropped in
 * over SMB between choosing the name and publishing would be lost.
 */
async function publishExclusive(
  fs: FsOps,
  part: string,
  dest: string
): Promise<void> {
  try {
    await fs.link(part, dest);
    return;
  } catch (e) {
    if (!linkUnsupported(e)) throw e;
  }
  await fs.copyFile(part, dest, fsConstants.COPYFILE_EXCL);
}

/** Write into the ref's folder without ever overwriting a file. */
export async function writeDocument(
  fs: FsOps,
  nasRoot: string,
  doc: Pick<ClaimedDoc, 'id' | 'ref'>,
  fileName: string,
  bytes: Uint8Array,
  sha256: string
): Promise<WriteResult> {
  if (!REF_RE.test(doc.ref)) {
    return { ok: false, outcome: 'failed', error: 'invalid folder reference' };
  }
  if (!ID_RE.test(doc.id)) {
    return { ok: false, outcome: 'failed', error: 'invalid document id' };
  }
  const folder = join(nasRoot, doc.ref);
  const incoming = join(nasRoot, INCOMING_DIR);
  const part = join(incoming, `${doc.id}.part`);
  if (!(await mkdirUnderRoot(fs, folder))) {
    return { ok: false, outcome: 'not_ready', error: 'NAS root vanished' };
  }
  const adopted = await findIdentical(fs, folder, fileName, bytes, sha256);
  if (adopted !== null) return { ok: true, name: adopted };
  if (!(await mkdirUnderRoot(fs, incoming))) {
    return { ok: false, outcome: 'not_ready', error: 'NAS root vanished' };
  }
  // A leftover part file from a crash may be a hard link to a published
  // file: unlink it rather than write through it.
  await fs.unlink(part).catch((e: unknown) => {
    if (errCode(e) !== 'ENOENT') throw e;
  });
  await fs.writeFile(part, bytes);
  try {
    let name: string | null = null;
    for (let i = 0; i < MAX_PUBLISH_TRIES && name === null; i++) {
      const candidate = await pickFreeName(fs, folder, fileName);
      try {
        await publishExclusive(fs, part, join(folder, candidate));
        name = candidate;
      } catch (e) {
        if (errCode(e) !== 'EEXIST') throw e;
      }
    }
    if (name === null) throw new Error('no free file name');
    const dest = join(folder, name);
    const { size } = await fs.stat(dest);
    if (size !== bytes.byteLength) {
      // Ours, just written and wrong: remove it so the retry starts clean.
      await fs.unlink(dest).catch(() => {});
      return {
        ok: false,
        outcome: 'retry',
        error: 'size mismatch after write',
      };
    }
    return { ok: true, name };
  } finally {
    await fs.unlink(part).catch(() => {});
  }
}

// ---------------------------------------------------------------- batch

export type BatchDeps = {
  config: WorkerConfig;
  rpc: Rpc;
  download: Download;
  /** Default: `makeStorageDownload(config)`. */
  storageDownload?: StorageDownload;
  fs?: FsOps;
  readMountInfo?: () => Promise<string>;
  log?: (line: string) => void;
  /** Checked between rows: an abort finishes the current file only. */
  signal?: AbortSignal;
};

export type BatchResult =
  | { ready: false; reason: string }
  | {
      ready: true;
      claimed: number;
      stored: number;
      duplicate: number;
      retry: number;
      failed: number;
      /** Claimed but left for the claim expiry (stopping). */
      skipped: number;
      settleErrors: number;
    };

type RowResult =
  | { outcome: 'stored'; sha256: string; size: number; name: string }
  | { outcome: 'duplicate'; sha256: string; size: number }
  | { outcome: 'retry' | 'failed'; error: string }
  /** The share went away mid-write: stop, settle nothing. */
  | { outcome: 'not_ready'; error: string };

async function processRow(
  doc: ClaimedDoc,
  deps: Required<
    Pick<BatchDeps, 'config' | 'rpc' | 'download' | 'storageDownload' | 'fs'>
  >
): Promise<RowResult> {
  // A customer's document has a media_url; a staff upload or case build
  // (180) has a storage pair instead. A row with neither is refused.
  let got: Downloaded;
  if (typeof doc.media_url === 'string') {
    got = await deps.download(doc.media_url, doc.id);
  } else if (doc.storage_bucket != null || doc.storage_path != null) {
    got = await deps.storageDownload(
      doc.storage_bucket ?? null,
      doc.storage_path ?? null
    );
  } else {
    return { outcome: 'failed', error: 'no document location' };
  }
  if (!got.ok) return { outcome: got.outcome, error: got.error };
  const bytes = got.bytes;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const size = bytes.byteLength;

  const existing = await deps.rpc('customer_documents_existing', {
    p_folder_id: doc.folder_id,
    p_sha256: sha256,
  });
  if (typeof existing === 'string' && existing !== '') {
    return { outcome: 'duplicate', sha256, size };
  }

  const fileName = fileNameFor(doc, deps.config.timeZone);
  const written = await writeDocument(
    deps.fs,
    deps.config.nasRoot,
    doc,
    fileName,
    bytes,
    sha256
  );
  if (!written.ok) return { outcome: written.outcome, error: written.error };
  return { outcome: 'stored', sha256, size, name: written.name };
}

export async function processBatch(deps: BatchDeps): Promise<BatchResult> {
  const fs = deps.fs ?? nodeFs;
  const log = deps.log ?? (() => {});
  const readMountInfo = deps.readMountInfo ?? readProcMountInfo;
  const storageDownload =
    deps.storageDownload ?? makeStorageDownload(deps.config);
  const state = await checkNas(deps.config, fs, readMountInfo);
  if (!state.ready) return state;

  const claimed = await deps.rpc('customer_documents_claim', {
    p_limit: deps.config.batchSize,
  });
  if (!Array.isArray(claimed))
    throw new Error('customer_documents_claim: not an array');
  const rows = claimed as ClaimedDoc[];

  const result = {
    ready: true as const,
    claimed: rows.length,
    stored: 0,
    duplicate: 0,
    retry: 0,
    failed: 0,
    skipped: 0,
    settleErrors: 0,
  };

  // The share can drop mid-batch. Stop at once and settle nothing more:
  // the remaining claims expire and the rows return to the queue.
  const stop = (i: number, reason: string): BatchResult => {
    log(
      `NAS not ready mid-batch (${reason}); ${rows.length - i} claimed row(s) left for the claim expiry`
    );
    return { ready: false, reason };
  };

  for (const [i, doc] of rows.entries()) {
    if (deps.signal?.aborted) {
      result.skipped++;
      continue;
    }
    const still = await checkNas(deps.config, fs, readMountInfo, false);
    if (!still.ready) return stop(i, still.reason);
    let row: RowResult;
    try {
      row = await processRow(doc, {
        config: deps.config,
        rpc: deps.rpc,
        download: deps.download,
        storageDownload,
        fs,
      });
    } catch (e) {
      row = { outcome: 'retry', error: describeError(e) };
    }
    if (row.outcome === 'not_ready') return stop(i, row.error);
    result[row.outcome]++;
    if (row.outcome !== 'stored') {
      const why = 'error' in row ? `: ${row.error}` : '';
      log(`row ${doc.id} (${doc.ref}) ${row.outcome}${why}`);
    }
    try {
      await deps.rpc('customer_documents_settle', {
        p_id: doc.id,
        p_outcome: row.outcome,
        // Exactly as the claim returned it: never through a Date.
        p_claimed_at: doc.claimed_at,
        p_sha256: 'sha256' in row ? row.sha256 : null,
        p_size: 'size' in row ? row.size : null,
        p_nas_name: row.outcome === 'stored' ? row.name : null,
        p_error: 'error' in row ? row.error : null,
      });
    } catch (e) {
      const hint = (e as { hint?: unknown })?.hint;
      if (hint === 'STALE_CLAIM' || hint === 'STATE') {
        // Another run re-claimed the row after the claim expiry, or has
        // already settled it: it owns the row now. A file written here
        // is adopted by that run (findIdentical), never filed twice.
        log(`row ${doc.id} (${doc.ref}) settle refused: ${hint}`);
        continue;
      }
      // The 15-minute claim expiry puts the row back in the queue.
      result.settleErrors++;
      log(`row ${doc.id} (${doc.ref}) settle failed: ${describeError(e)}`);
    }
  }
  return result;
}

// --------------------------------------------------------------- worker

export type WorkerDeps = Partial<Omit<BatchDeps, 'config'>> & {
  /** One batch, then return. */
  once?: boolean;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    if (signal?.aborted) return done();
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/** Runs until `signal` aborts (or one batch with `once`); answers an exit code. */
export async function runWorker(
  config: WorkerConfig,
  deps: WorkerDeps = {}
): Promise<{ exitCode: number }> {
  const now = deps.now ?? (() => new Date());
  const log =
    deps.log ??
    ((line: string) =>
      console.log(`${now().toISOString()} [customer-docs] ${line}`));
  const sleep = deps.sleep ?? abortableSleep;
  const rpc = deps.rpc ?? makeRpc(config);
  const download = deps.download ?? makeDownload(config);
  const storageDownload = deps.storageDownload ?? makeStorageDownload(config);
  let lastState = '';

  for (;;) {
    let ok = true;
    let full = false;
    try {
      const r = await processBatch({
        ...deps,
        config,
        rpc,
        download,
        storageDownload,
        log,
      });
      const stateLine = r.ready ? 'ready' : `not ready: ${r.reason}`;
      if (stateLine !== lastState) {
        log(`NAS ${stateLine}`);
        lastState = stateLine;
      }
      if (!r.ready) {
        ok = false;
      } else {
        if (r.claimed > 0) {
          log(
            `batch: claimed ${r.claimed}, stored ${r.stored}, duplicate ${r.duplicate}, ` +
              `retry ${r.retry}, failed ${r.failed}` +
              (r.skipped ? `, left for later ${r.skipped}` : '')
          );
        }
        ok = r.retry === 0 && r.failed === 0 && r.settleErrors === 0;
        full = r.claimed >= config.batchSize;
      }
    } catch (e) {
      ok = false;
      log(`batch error: ${describeError(e)}`);
    }
    if (deps.once) return { exitCode: ok ? 0 : 1 };
    if (deps.signal?.aborted) return { exitCode: 0 };
    if (!full) await sleep(config.pollSeconds * 1000, deps.signal);
    if (deps.signal?.aborted) return { exitCode: 0 };
  }
}
