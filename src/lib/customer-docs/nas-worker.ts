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

import { detectDocType } from '@/lib/customer-docs/doc-detect';
import {
  extractDocText,
  hasTextLayer,
  ocrImage,
  ocrPdfFirstPage,
  sniffKind,
  type DocTextOptions,
} from '@/lib/customer-docs/doc-text';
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
  /** Name each copy by its detected document type (CUSTOMER_DOCS_DETECT). */
  detect: boolean;
  /** tesseract's `-l` list, e.g. 'eng+ara' (CUSTOMER_DOCS_OCR_LANGS). */
  ocrLangs: string;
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

  const detectRaw = (env.CUSTOMER_DOCS_DETECT || '').trim().toLowerCase();
  let detect: boolean;
  if (['', 'on', '1', 'true'].includes(detectRaw)) detect = true;
  else if (['off', '0', 'false'].includes(detectRaw)) detect = false;
  else {
    return {
      error: 'invalid configuration: CUSTOMER_DOCS_DETECT must be on or off',
    };
  }

  // It goes on tesseract's command line: refuse rather than pass through.
  const ocrLangs = (env.CUSTOMER_DOCS_OCR_LANGS || '').trim() || 'eng+ara';
  if (!/^[a-z_]+(\+[a-z_]+)*$/.test(ocrLangs)) {
    return {
      error:
        'invalid configuration: CUSTOMER_DOCS_OCR_LANGS must look like eng+ara',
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
      detect,
      ocrLangs,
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

// Names a phone, scanner or app makes up: they say nothing a type label
// does not say better. Tested after a trailing " (n)" is cut.
const GENERIC_NAMES: RegExp[] = [
  /^img[-_ ]?\d[\w-]*$/i,
  /^img[-_]\w[\w-]*$/i,
  /^whatsapp[ _](image|document|video|audio)\b/i,
  /^pxl_/i,
  /^dsc[_fn]?\d/i,
  /^screenshot/i,
  /^screen[ _]shot\b/i,
  /^camscanner\b/i,
  /^scan(ned)?[ _-]*\d*$/i,
  /^(document|doc|file|untitled|new[ _-]document)[ _-]*(\d+|\(\d+\))?$/i,
  /^(photo|image|picture)[ _-]*(\d+|\(\d+\))?$/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^(?=(?:[^0-9a-f]*[0-9a-f]){16})[0-9a-f][0-9a-f-]*$/i,
];

const FILLER_WORDS = new Set([
  'copy',
  'scan',
  'scanned',
  'final',
  'new',
  'doc',
  'pdf',
  'file',
]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The label at the start of `rest`, with the separators after it. */
function leadingLabelRe(label: string): RegExp | null {
  const words = label.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return null;
  const parts = words.map((w) =>
    /^licen[cs]e$/i.test(w) ? 'licen[cs]e' : escapeRegExp(w)
  );
  return new RegExp(
    `^${parts.join('[\\s\\p{P}_]*')}(?!\\p{L})[\\s\\-_.,]*`,
    'iu'
  );
}

/**
 * What a typed name keeps of the sender's own name or caption: nothing
 * when that is a camera/app default, repeats the label, or is only
 * digits, dates and filler words.
 */
function restFor(
  doc: Pick<ClaimedDoc, 'kind' | 'original_name' | 'caption'>,
  label: string
): string {
  const firstLine = (s: string | null) =>
    (s || '').trim().split(/\r\n|\r|\n/)[0];
  let rest: string;
  if (doc.kind === 'image') {
    rest = sanitizeBase(firstLine(doc.caption), '');
  } else {
    const [nameBase] = splitExtension((doc.original_name || '').trim());
    rest =
      sanitizeBase(nameBase, '') || sanitizeBase(firstLine(doc.caption), '');
  }
  const bare = rest.replace(/\s*\(\d+\)$/, '');
  if (GENERIC_NAMES.some((re) => re.test(bare))) return '';
  const lead = leadingLabelRe(label);
  if (lead) rest = sanitizeBase(rest.replace(lead, ''), '');
  if (!/\p{L}/u.test(rest)) return '';
  const words = rest
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !/^\p{N}+$/u.test(w));
  if (words.every((w) => FILLER_WORDS.has(w))) return '';
  return rest;
}

/**
 * The copy's name: `<stamp> <base>.<ext>`, or with a detected type
 * `<stamp> <Label>[ - <rest>].<ext>`. The 200-byte cap cuts `<rest>`,
 * never the label.
 */
export function fileNameFor(
  doc: Pick<
    ClaimedDoc,
    'kind' | 'mime' | 'original_name' | 'caption' | 'received_at'
  >,
  timeZone: string,
  typeLabel?: string | null
): string {
  const ext = extensionFor(doc.original_name, doc.mime);
  const label = typeLabel ? sanitizeBase(typeLabel, '') : '';
  if (label) {
    const head = `${stampFor(doc.received_at, timeZone)} ${label}`;
    const budget =
      MAX_NAME_BYTES -
      Buffer.byteLength(head, 'utf8') -
      Buffer.byteLength(` - .${ext}`, 'utf8');
    let rest = restFor(doc, label);
    if (Buffer.byteLength(rest, 'utf8') > budget) {
      rest =
        budget > 0
          ? cutToBytes(rest, budget).replace(/(?<![ .])[ .]+$/, '')
          : '';
    }
    return rest ? `${head} - ${rest}.${ext}` : `${head}.${ext}`;
  }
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
 * A file already in the folder with exactly these bytes, named one of
 * `fileNames` or its ` (n)` variant: what an earlier attempt published
 * before its settle was lost. The names are tried in order: the typed
 * name, then the untyped one, since an earlier attempt's detection may
 * have come out differently (tools installed since, a timeout). Size
 * first, then at most MAX_ADOPT_HASHES reads in all. A candidate that
 * cannot be read (gone, or locked by a person over SMB) is just not
 * adopted.
 */
async function findIdentical(
  fs: FsOps,
  folder: string,
  fileNames: string[],
  bytes: Uint8Array,
  sha256: string
): Promise<string | null> {
  const listed = await fs.readdir(folder);
  const seen = new Set<string>();
  const candidates: { name: string }[] = [];
  for (const fileName of fileNames) {
    const matches = listed
      .map((name) => ({ name, n: variantOf(name, fileName) }))
      .filter((c): c is { name: string; n: number } => c.n !== null)
      .sort((a, b) => a.n - b.n);
    for (const c of matches) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      candidates.push(c);
    }
  }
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
  sha256: string,
  /** Also adopted: the name without a detected type. */
  untypedName?: string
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
  const adopted = await findIdentical(
    fs,
    folder,
    untypedName ? [fileName, untypedName] : [fileName],
    bytes,
    sha256
  );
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

/** A file's document type, or null. Must not throw; the caller guards anyway. */
export type Detect = (bytes: Uint8Array) => Promise<{ label: string } | null>;

// The last OCR pass: English only, automatic page segmentation with
// orientation detection. Measured on 60 real ID documents it read 31
// where eng+ara (default psm 3) read 23, mostly passports' machine-readable
// zones, and no setting ever produced a wrong type. Arabic documents still
// need eng+ara, so this is a fallback, never a replacement.
export const OCR_FALLBACK = { ocrLangs: 'eng', psm: 1 } as const;

/**
 * The document type of a file, read locally: its PDF text layer or OCR,
 * then doc-detect's rules. No AI, nothing leaves the machine. A PDF whose
 * text layer says nothing recognisable (garbled fonts, a stamp over a
 * scan) gets one OCR pass of its first page. A PDF or image still without
 * a type gets one more OCR pass with OCR_FALLBACK. At most 2 tesseract
 * runs per file: a PDF gets either extractDocText's own page-1 OCR or the
 * text-layer retry, then the English fallback; pdftoppm can render page 1
 * twice. Each run uses settings the other did not.
 */
export async function detectDocument(
  bytes: Uint8Array,
  ocrLangs: string,
  opts?: Omit<DocTextOptions, 'ocrLangs'>
): Promise<{ label: string } | null> {
  const textOpts = { ...opts, ocrLangs };
  const got = await extractDocText(bytes, textOpts);
  if (got !== null) {
    const guess = detectDocType(got.text);
    if (guess !== null) return guess;
    // A short text layer already had its OCR pass inside extractDocText.
    if (got.source === 'pdf-text' && hasTextLayer(got.text)) {
      const ocr = await ocrPdfFirstPage(bytes, textOpts);
      const second = ocr === null ? null : detectDocType(ocr);
      if (second !== null) return second;
    }
  }
  const kind = sniffKind(bytes);
  const fallbackOpts = { ...opts, ...OCR_FALLBACK };
  let text: string | null = null;
  if (kind === 'pdf') text = await ocrPdfFirstPage(bytes, fallbackOpts);
  else if (kind === 'jpeg' || kind === 'png') {
    text = await ocrImage(bytes, fallbackOpts);
  }
  return text === null ? null : detectDocType(text);
}

export const DETECT_TOOLS = ['pdftotext', 'pdftoppm', 'tesseract'] as const;
// The PATH doc-text gives its children.
const TOOL_DIRS = ['/usr/local/bin', '/usr/bin', '/bin'];

/** The detection tools found in none of doc-text's PATH directories. */
export async function missingDetectTools(): Promise<string[]> {
  const missing: string[] = [];
  for (const tool of DETECT_TOOLS) {
    let found = false;
    for (const dir of TOOL_DIRS) {
      try {
        await stat(join(dir, tool));
        found = true;
        break;
      } catch {
        // Not here (or not readable to us): try the next directory.
      }
    }
    if (!found) missing.push(tool);
  }
  return missing;
}

export type BatchDeps = {
  config: WorkerConfig;
  rpc: Rpc;
  download: Download;
  /** Default: `detectDocument` with `config.ocrLangs`. */
  detect?: Detect;
  /** Default: `makeStorageDownload(config)`. */
  storageDownload?: StorageDownload;
  fs?: FsOps;
  readMountInfo?: () => Promise<string>;
  log?: (line: string) => void;
  /** Checked between rows: an abort finishes the current file only. */
  signal?: AbortSignal;
  /**
   * Monotonic clock (ms) for the detection budget: a wall-clock step (NTP)
   * must not change how long the batch has run. Default: `performance.now`.
   */
  monoNow?: () => number;
};

/**
 * One bad PDF can take ~200 s to read (pdftotext 20 s plus two
 * pdftoppm/tesseract rounds), and a claim expires after 15 minutes. Once a
 * batch has run this long, its remaining rows are saved without reading
 * them: the old, untyped name.
 */
export const DETECT_BATCH_BUDGET_MS = 10 * 60_000;

export type BatchResult =
  | { ready: false; reason: string }
  | {
      ready: true;
      claimed: number;
      stored: number;
      /** Stored rows whose name carries a detected document type. */
      typed: number;
      duplicate: number;
      retry: number;
      failed: number;
      /** Claimed but left for the claim expiry (stopping). */
      skipped: number;
      /** Stored untyped because the batch had outrun the detection budget. */
      budgetUntyped: number;
      settleErrors: number;
    };

type RowResult =
  | {
      outcome: 'stored';
      sha256: string;
      size: number;
      name: string;
      typed: boolean;
    }
  | { outcome: 'duplicate'; sha256: string; size: number }
  | { outcome: 'retry' | 'failed'; error: string }
  /** The share went away mid-write: stop, settle nothing. */
  | { outcome: 'not_ready'; error: string };

/** 1 for `fileName` itself, n for its ` (n)` variant, else null. */
function variantOf(name: string, fileName: string): number | null {
  if (name === fileName) return 1;
  const dot = fileName.lastIndexOf('.');
  const head = `${fileName.slice(0, dot)} (`;
  const tail = `)${fileName.slice(dot)}`;
  if (!name.startsWith(head) || !name.endsWith(tail)) return null;
  const n = name.slice(head.length, name.length - tail.length);
  return /^[0-9]{1,6}$/.test(n) ? Number(n) : null;
}

/**
 * The detected type's label, or null. Detection is a nicety on the
 * name: whatever goes wrong in it, the file is still saved, under the
 * name it would have had without it.
 */
async function typeLabelOf(
  bytes: Uint8Array,
  deps: Pick<BatchDeps, 'config'> & { detect: Detect }
): Promise<string | null> {
  if (!deps.config.detect) return null;
  try {
    const guess = await deps.detect(bytes);
    return typeof guess?.label === 'string'
      ? sanitizeBase(guess.label, '') || null
      : null;
  } catch {
    return null;
  }
}

async function processRow(
  doc: ClaimedDoc,
  deps: Required<
    Pick<
      BatchDeps,
      'config' | 'rpc' | 'download' | 'storageDownload' | 'fs' | 'detect'
    >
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

  // Only now: a duplicate is never read, let alone OCR'd.
  const label = await typeLabelOf(bytes, deps);
  const untyped = fileNameFor(doc, deps.config.timeZone);
  const fileName = label
    ? fileNameFor(doc, deps.config.timeZone, label)
    : untyped;
  const written = await writeDocument(
    deps.fs,
    deps.config.nasRoot,
    doc,
    fileName,
    bytes,
    sha256,
    fileName === untyped ? undefined : untyped
  );
  if (!written.ok) return { outcome: written.outcome, error: written.error };
  return {
    outcome: 'stored',
    sha256,
    size,
    name: written.name,
    // An adopted untyped copy keeps its untyped name.
    typed: label !== null && variantOf(written.name, fileName) !== null,
  };
}

export async function processBatch(deps: BatchDeps): Promise<BatchResult> {
  const fs = deps.fs ?? nodeFs;
  const log = deps.log ?? (() => {});
  const readMountInfo = deps.readMountInfo ?? readProcMountInfo;
  const storageDownload =
    deps.storageDownload ?? makeStorageDownload(deps.config);
  const detect =
    deps.detect ??
    ((bytes: Uint8Array) => detectDocument(bytes, deps.config.ocrLangs));
  const monoNow = deps.monoNow ?? (() => performance.now());
  const state = await checkNas(deps.config, fs, readMountInfo);
  if (!state.ready) return state;

  const claimed = await deps.rpc('customer_documents_claim', {
    p_limit: deps.config.batchSize,
  });
  if (!Array.isArray(claimed))
    throw new Error('customer_documents_claim: not an array');
  const rows = claimed as ClaimedDoc[];

  const startedAt = monoNow();
  const noDetect: Detect = async () => null;

  const result = {
    ready: true as const,
    claimed: rows.length,
    stored: 0,
    typed: 0,
    duplicate: 0,
    retry: 0,
    failed: 0,
    skipped: 0,
    budgetUntyped: 0,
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
    const overBudget = monoNow() - startedAt >= DETECT_BATCH_BUDGET_MS;
    let row: RowResult;
    try {
      row = await processRow(doc, {
        config: deps.config,
        rpc: deps.rpc,
        download: deps.download,
        storageDownload,
        fs,
        detect: overBudget ? noDetect : detect,
      });
    } catch (e) {
      row = { outcome: 'retry', error: describeError(e) };
    }
    if (row.outcome === 'not_ready') return stop(i, row.error);
    result[row.outcome]++;
    if (row.outcome === 'stored' && row.typed) result.typed++;
    if (row.outcome === 'stored' && overBudget && deps.config.detect)
      result.budgetUntyped++;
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
  /** Default: `missingDetectTools`. */
  missingTools?: () => Promise<string[]>;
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

  // Once, so an operator can tell why nothing gets a type: a missing
  // tool only ever shows as names without one.
  if (!config.detect) {
    log('document types: off');
  } else {
    const missing = await (deps.missingTools ?? missingDetectTools)();
    log(
      missing.length
        ? `document types: on; missing ${missing.join(', ')}`
        : 'document types: on'
    );
  }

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
            `batch: claimed ${r.claimed}, stored ${r.stored}, typed ${r.typed}, ` +
              `duplicate ${r.duplicate}, ` +
              `retry ${r.retry}, failed ${r.failed}` +
              (r.budgetUntyped
                ? `, untyped (time budget) ${r.budgetUntyped}`
                : '') +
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
