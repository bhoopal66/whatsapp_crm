/**
 * Pure logic behind the customer page's WhatsApp history section
 * (migration 400): which source needs which files, the size limits the
 * extractor enforces (checked here first so a too-big file never starts
 * an upload), the crypt15 key format, the translated line for a failed
 * import's error code, and when the list keeps polling. No I/O, so it
 * can be tested in node.
 */

import { safeStoredMime } from '@/lib/storage/safe-mime';

export const WA_HISTORY_SOURCES = [
  'android_crypt15',
  'android_crypt14',
  'android_crypt12',
  'android_plain',
] as const;
export type WaHistorySourceUi = (typeof WA_HISTORY_SOURCES)[number];

export type WaHistoryFileSlot = 'backup' | 'key_file' | 'wa_db' | 'media';

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

/** The sidecar's limits (scripts/wa-extractor): backup 1 GiB, key file 1 KiB, wa.db 256 MiB, media zip 4 GiB. */
export const WA_HISTORY_LIMITS: Record<WaHistoryFileSlot, number> = {
  backup: GIB,
  key_file: KIB,
  wa_db: 256 * MIB,
  media: 4 * GIB,
};

/** How the key is given: typed 64 hex (crypt15), a key file (crypt12/14), or none (plain). */
export function keyMode(source: WaHistorySourceUi): 'hex' | 'file' | 'none' {
  switch (source) {
    case 'android_crypt15':
      return 'hex';
    case 'android_crypt14':
    case 'android_crypt12':
      return 'file';
    case 'android_plain':
      return 'none';
    default: {
      const never: never = source;
      return never;
    }
  }
}

/** A crypt15 key with its spaces dropped, lower-cased. */
export function normalizeHexKey(raw: string): string {
  return raw.replace(/\s+/g, '').toLowerCase();
}

/** Exactly 64 hex characters once spaces are dropped. */
export function isHexKey(raw: string): boolean {
  return /^[0-9a-f]{64}$/.test(normalizeHexKey(raw));
}

export type PickedFiles = Record<WaHistoryFileSlot, { size: number } | null>;

export type ImportFormProblem =
  | { kind: 'missing'; slot: 'backup' | 'key_file' }
  | { kind: 'empty'; slot: WaHistoryFileSlot }
  | { kind: 'too_large'; slot: WaHistoryFileSlot }
  | { kind: 'bad_key' };

/** The file slots a source sends, in form order. */
export function slotsFor(source: WaHistorySourceUi): WaHistoryFileSlot[] {
  return keyMode(source) === 'file'
    ? ['backup', 'key_file', 'wa_db', 'media']
    : ['backup', 'wa_db', 'media'];
}

/**
 * Every reason the form can't be sent yet, in field order; an empty list
 * means it may. A file the source doesn't use (a key file for crypt15 or
 * plain) is ignored, never sent.
 */
export function validateImportForm(input: {
  source: WaHistorySourceUi;
  files: PickedFiles;
  hexKey: string;
}): ImportFormProblem[] {
  const problems: ImportFormProblem[] = [];
  for (const slot of slotsFor(input.source)) {
    const f = input.files[slot];
    if (!f) {
      if (slot === 'backup' || slot === 'key_file')
        problems.push({ kind: 'missing', slot });
      continue;
    }
    if (f.size <= 0) problems.push({ kind: 'empty', slot });
    else if (f.size > WA_HISTORY_LIMITS[slot])
      problems.push({ kind: 'too_large', slot });
  }
  if (keyMode(input.source) === 'hex' && !isHexKey(input.hexKey))
    problems.push({ kind: 'bad_key' });
  return problems;
}

/** The `files` body of POST …/wa-history/imports: the sizes of the files this source sends. */
export function importRequestFiles(
  source: WaHistorySourceUi,
  files: PickedFiles
): Partial<Record<WaHistoryFileSlot, { size: number }>> {
  const out: Partial<Record<WaHistoryFileSlot, { size: number }>> = {};
  for (const slot of slotsFor(source)) {
    const f = files[slot];
    if (f) out[slot] = { size: f.size };
  }
  return out;
}

/** The body of POST …/start: the typed key for crypt15 only; nothing else carries one. */
export function startRequestBody(
  source: WaHistorySourceUi,
  hexKey: string
): { key?: string } {
  return keyMode(source) === 'hex' ? { key: normalizeHexKey(hexKey) } : {};
}

/** The error codes a failed import can carry (spec, 2026-12-06). */
export const WA_HISTORY_ERROR_CODES = [
  'unauthorized',
  'too_large',
  'no_disk_space',
  'busy',
  'bad_request',
  'bad_key',
  'bad_backup',
  'no_chat',
  'timeout',
  'internal',
  'unreachable',
  'bad_response',
  'key_required',
  'staged_size_mismatch',
  'staging_download_failed',
  'bad_chat_json',
  'foreign_jid',
  'bad_message',
  'storage_upload_failed',
  'insert_failed',
  'stale',
  'cancelled',
] as const;
export type WaHistoryErrorCode = (typeof WA_HISTORY_ERROR_CODES)[number];

/** The message key (under `WaHistory.errors`) for a stored error code; an unknown or missing code reads as `generic`. */
export function errorMessageKey(
  code: string | null | undefined
): WaHistoryErrorCode | 'generic' {
  return (WA_HISTORY_ERROR_CODES as readonly string[]).includes(code ?? '')
    ? (code as WaHistoryErrorCode)
    : 'generic';
}

/** The `{ error }` codes the import and start routes answer with. */
export const WA_HISTORY_ROUTE_ERRORS = [
  'import_running',
  'not_queued',
  'extractor_not_configured',
  'bad_key',
  'key_required',
  'key_not_allowed',
] as const;
export type WaHistoryRouteError = (typeof WA_HISTORY_ROUTE_ERRORS)[number];

/** The message key (under `WaHistory.routeErrors`) for a route's `{ error }`; anything else is `generic`. */
export function routeErrorKey(code: unknown): WaHistoryRouteError | 'generic' {
  return typeof code === 'string' &&
    (WA_HISTORY_ROUTE_ERRORS as readonly string[]).includes(code)
    ? (code as WaHistoryRouteError)
    : 'generic';
}

export const WA_HISTORY_POLL_MS = 5000;

/** Keep polling the list while any import is queued or running. */
export function shouldPoll(
  imports: readonly { status: string }[] | null
): boolean {
  return (
    !!imports &&
    imports.some((i) => i.status === 'queued' || i.status === 'running')
  );
}

export const WA_HISTORY_STATUSES = [
  'queued',
  'running',
  'done',
  'failed',
] as const;
export type WaHistoryStatus = (typeof WA_HISTORY_STATUSES)[number];

/** A known status, or `queued` for anything else (it only colours a chip). */
export function importStatus(status: string): WaHistoryStatus {
  return (WA_HISTORY_STATUSES as readonly string[]).includes(status)
    ? (status as WaHistoryStatus)
    : 'queued';
}

/** The chip tone per status (semantic tokens only). */
export function statusTone(status: WaHistoryStatus): string {
  switch (status) {
    case 'done':
      return 'bg-success-soft text-success';
    case 'failed':
      return 'bg-destructive-soft text-destructive';
    case 'running':
      return 'bg-info-soft text-info';
    case 'queued':
      return 'bg-muted text-muted-foreground';
    default: {
      const never: never = status;
      return never;
    }
  }
}

export const WA_HISTORY_KINDS = [
  'text',
  'image',
  'video',
  'audio',
  'voice',
  'document',
  'sticker',
  'location',
  'contact',
  'system',
  'deleted',
  'other',
] as const;
export type WaHistoryKind = (typeof WA_HISTORY_KINDS)[number];

/** A stored kind, or `other` for anything this build doesn't know. */
export function messageKind(kind: string | null | undefined): WaHistoryKind {
  return (WA_HISTORY_KINDS as readonly string[]).includes(kind ?? '')
    ? (kind as WaHistoryKind)
    : 'other';
}

/**
 * How a message's media is shown. `mime` is the `media_mime` column,
 * which is whatever the customer's phone backup claimed, so it is not
 * trusted as written. With no MIME type stored the kind decides. With one,
 * it is first passed through `safeStoredMime` (the helper every writer of
 * the private buckets uses): only the sanitised type counts, and it is
 * shown inline only when that is image/*, video/* or audio/*. A type the
 * helper refuses (SVG, HTML, several comma-joined types, anything off its
 * allowlist) becomes `application/octet-stream`, so it is a `file`: a
 * download link, never rendered (`mediaUrlOptions`).
 */
export function mediaPresentation(
  kind: string,
  mime: string | null
): 'image' | 'video' | 'audio' | 'file' {
  if (mime && mime.trim()) {
    const m = safeStoredMime(mime);
    if (m.startsWith('image/')) return 'image';
    if (m.startsWith('video/')) return 'video';
    if (m.startsWith('audio/')) return 'audio';
    return 'file';
  }
  if (kind === 'image' || kind === 'sticker') return 'image';
  if (kind === 'video') return 'video';
  if (kind === 'audio' || kind === 'voice') return 'audio';
  return 'file';
}

/**
 * The `createSignedUrl` options: a `file` is served as an attachment
 * (Content-Disposition), named after the original when known, so the
 * browser downloads it instead of rendering it.
 */
export function mediaUrlOptions(
  how: ReturnType<typeof mediaPresentation>,
  name: string | null
): { download: string | true } | undefined {
  return how === 'file' ? { download: name || true } : undefined;
}

/**
 * Reactions as [emoji, count] pairs, most first. The jsonb is the
 * exporter's: `{ "<sender>": "<emoji>" }`, or an array of emoji or
 * `{ emoji }`; anything else shows no reaction rather than failing.
 */
export function reactionList(reactions: unknown): [string, number][] {
  if (!reactions || typeof reactions !== 'object') return [];
  const counts = new Map<string, number>();
  const add = (emoji: unknown) => {
    if (typeof emoji === 'string' && emoji)
      counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
  };
  if (Array.isArray(reactions)) {
    for (const r of reactions)
      add(
        typeof r === 'string'
          ? r
          : r && typeof r === 'object'
            ? (r as { emoji?: unknown }).emoji
            : null
      );
  } else {
    for (const v of Object.values(reactions as Record<string, unknown>)) add(v);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

const base = (contactId: string) =>
  `/api/contacts/${encodeURIComponent(contactId)}/wa-history`;

/** The messages route URL for one page. */
export function messagesUrl(
  contactId: string,
  opts: { before?: string | null; q?: string; limit?: number } = {}
): string {
  const p = new URLSearchParams();
  if (opts.before) p.set('before', opts.before);
  const q = opts.q?.trim();
  if (q) p.set('q', q);
  if (opts.limit) p.set('limit', String(opts.limit));
  const qs = p.toString();
  return `${base(contactId)}/messages${qs ? `?${qs}` : ''}`;
}

export const waHistoryUrls = {
  list: (contactId: string) => base(contactId),
  imports: (contactId: string) => `${base(contactId)}/imports`,
  start: (contactId: string, importId: string) =>
    `${base(contactId)}/imports/${encodeURIComponent(importId)}/start`,
  cancel: (contactId: string, importId: string) =>
    `${base(contactId)}/imports/${encodeURIComponent(importId)}/cancel`,
  uploadToken: (contactId: string, importId: string) =>
    `${base(contactId)}/imports/${encodeURIComponent(importId)}/upload-token`,
  export: (contactId: string, format: 'json' | 'csv') =>
    `${base(contactId)}/export?format=${format}`,
};

/** Bytes as a short label (B, KB, MB, GB); limits are binary, so 1 GiB reads "1 GB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const n = i === 0 || Number.isInteger(v) ? String(v) : v.toFixed(1);
  return `${n} ${units[i]}`;
}

/** Upload progress over all files, 0–100, from the bytes of the files finished so far. */
export function uploadPercent(doneBytes: number, totalBytes: number): number {
  if (totalBytes <= 0) return 0;
  return Math.min(100, Math.round((doneBytes / totalBytes) * 100));
}
