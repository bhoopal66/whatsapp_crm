/**
 * WhatsApp history import (migration 400), the background half: the
 * staged files to the extractor sidecar, its zip into
 * `wa_history_messages`, media into `wa-history-media`. Server-only; the
 * start route calls `wa_history_import_start` first and runs this inside
 * `after()`, so the import is already `running`.
 *
 * Never throws: every failure finishes the import `failed` with a code
 * (`^[a-z_]{1,40}$`, never free text). One import at a time in this
 * process (parsing chat.json is heavy): a second ends `busy` before it
 * reads anything. While a run is alive it beats
 * `wa_history_import_heartbeat` every minute, so the database can tell a
 * run cut off by a restart (stale after 10 minutes without a beat). A run
 * stops when its import has ended: a beat answering `false` (the database
 * failed it as stale, it was cancelled, or its row is gone) ends it
 * `stale`, and RUN_MAX_MS after it started it ends `timeout` (the
 * database's own ceiling). Either aborts the extractor call in flight and
 * is checked before every media entry, every insert batch and the final
 * finish, so a slow run never holds the one-at-a-time slot for days. After
 * extraction nothing can hang it: every RPC and Storage call has its own
 * deadline (RPC_TIMEOUT_MS: ends the run `timeout`; one upload
 * UPLOAD_TIMEOUT_MS: that upload failed, see below). Whatever happens, the zip is
 * closed, all four staged objects are removed and the temp dir deleted.
 * Logs carry ids, counts, durations and codes only: never the phone
 * number, message text or the backup's key. The key is passed to the
 * extractor and dropped right after; no rpc or storage call, log, error
 * or returned value ever carries it.
 *
 * Staged objects (`wa-history-staging`, `account-<a>/staging/<import>/
 * {backup,key_file,wa_db,media}`) are listed for their exact sizes,
 * because the extractor client sends each part with a fixed length.
 * Media is hashed, then uploaded once per file to `wa-history-media` as
 * `account-<a>/wa-history/<contact>/<sha256>.<ext>` (upsert false; an
 * object already there is the same bytes, so "already exists" is success),
 * with the Content-Type `safeStoredMime` allows (never the backup's own
 * claim). An upload that fails skips that file (the row stays
 * `media_missing`); five failures in a row fail the import.
 * A message's thumbnail (`thumb`) is stored the same way into `thumb_path`
 * (`image/jpeg` only when its bytes are a JPEG); a missing one is no error.
 * `calls.json` records become `system` rows, `raw` verbatim.
 *
 * No AI is called on this path, so `assertAiTransfer` does not apply.
 */
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Readable } from 'node:stream';

import type { SupabaseClient } from '@supabase/supabase-js';

import { safeStoredMime } from '@/lib/storage/safe-mime';

import {
  extractHistory,
  ExtractorPartError,
  type ExtractorConfig,
  type ExtractorFilePart,
  type WaHistorySource,
} from './extractor-client';
import {
  parseCallsJson,
  parseChatJson,
  WaHistoryParseError,
  type WaHistoryRow,
} from './parse';
import {
  WA_HISTORY_MEDIA_BUCKET,
  WA_HISTORY_STAGING_BUCKET,
} from './housekeeping';
import { readExtractorZip, WaHistoryZipError, type ExtractorZip } from './zip';

export type WaHistoryAdmin = Pick<SupabaseClient, 'rpc'> & {
  storage: SupabaseClient['storage'];
};

export interface WaHistoryCounts {
  message_count: number;
  inserted_count: number;
  duplicate_count: number;
  media_count: number;
  media_missing_count: number;
  chat_name: string | null;
}

export const STAGED_PARTS = ['backup', 'key_file', 'wa_db', 'media'] as const;
type StagedPart = (typeof STAGED_PARTS)[number];

/** One `wa_history_messages_add` call: at most this many rows ... */
export const INSERT_BATCH_ROWS = 500;
/** ... and about this many bytes of JSON (a larger row goes alone). */
export const INSERT_BATCH_JSON_BYTES = 5 * 1024 * 1024;

const CODE_RE = /^[a-z_]{1,40}$/;

/** Each RPC and Storage call (but an upload) ends within this ... */
export const RPC_TIMEOUT_MS = 60_000;
/** ... one media upload within this ... */
export const UPLOAD_TIMEOUT_MS = 120_000;
/** ... and a live run beats this often (stale after 10 minutes). */
export const HEARTBEAT_MS = 60_000;
/** A run stops `timeout` after this, the database's own 6-hour ceiling. */
export const RUN_MAX_MS = 6 * 60 * 60_000;

/** Whether this process is running an import (one at a time). */
let importActive = false;

/** A failure that finishes the import with `code`. */
class ImportFailure extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ImportFailure';
  }
}

/**
 * `call`'s answer, or `timedOut()` once `ms` have passed: then `call`'s
 * signal is aborted too, for a client that takes one.
 */
function withDeadline<T>(
  ms: number,
  call: (signal: AbortSignal) => PromiseLike<T>,
  timedOut: () => Error = () => new ImportFailure('timeout')
): Promise<T> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(timedOut());
      ctl.abort();
    }, ms);
    Promise.resolve(call(ctl.signal)).then(resolve, reject);
  }).finally(() => clearTimeout(timer));
}

/**
 * `admin` for `storeMedia`, each upload raced against UPLOAD_TIMEOUT_MS
 * (storage-js takes no signal on upload). Only `storage.from(b).upload`
 * is wrapped; everything else reaches the real client.
 */
function withUploadDeadline(admin: WaHistoryAdmin): WaHistoryAdmin {
  const from = (bucket: string) => {
    const api = admin.storage.from(bucket);
    const upload: typeof api.upload = (...a) =>
      withDeadline(UPLOAD_TIMEOUT_MS, () => api.upload(...a));
    return Object.assign(Object.create(api) as typeof api, { upload });
  };
  return {
    rpc: admin.rpc.bind(admin),
    storage: Object.assign(
      Object.create(admin.storage) as WaHistoryAdmin['storage'],
      { from }
    ),
  };
}

/**
 * chat.json and calls.json parsed. Synchronous, and the only holder of the
 * text: it is garbage once this returns, before any row or media is stored.
 */
function parseExtracted(
  zip: ExtractorZip,
  phoneDigits: string
): { chats: ReturnType<typeof parseChatJson>; calls: WaHistoryRow[] } {
  const { chatJson, callsJson } = zip.takeJson();
  return {
    chats: parseChatJson(chatJson, phoneDigits),
    calls: callsJson === null ? [] : parseCallsJson(callsJson),
  };
}

export function stagingPrefix(accountId: string, importId: string): string {
  return `account-${accountId}/staging/${importId}`;
}

/** The object's extension: lowercase alphanumerics, else `bin`. */
export function mediaExtension(entry: string): string {
  const base = entry.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : 'bin';
}

function isAlreadyExists(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  return (
    e.status === 409 ||
    e.statusCode === '409' ||
    (typeof e.message === 'string' && /already exists/i.test(e.message))
  );
}

/** Rows into `messages_add` batches: ≤ 500 rows and ≈ 5 MB of JSON. */
export function batchRows(
  rows: WaHistoryRow[],
  maxRows = INSERT_BATCH_ROWS,
  maxBytes = INSERT_BATCH_JSON_BYTES
): WaHistoryRow[][] {
  const batches: WaHistoryRow[][] = [];
  let cur: WaHistoryRow[] = [];
  let bytes = 2; // "[]"
  for (const row of rows) {
    const len = Buffer.byteLength(JSON.stringify(row)) + 1; // and a comma
    if (cur.length > 0 && (cur.length >= maxRows || bytes + len > maxBytes)) {
      batches.push(cur);
      cur = [];
      bytes = 2;
    }
    cur.push(row);
    bytes += len;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

async function hashEntry(
  zip: ExtractorZip,
  entry: string
): Promise<{ sha256: string; size: number; jpeg: boolean }> {
  const hash = createHash('sha256');
  let size = 0;
  let head = Buffer.alloc(0);
  for await (const chunk of (await zip.openMedia(
    entry
  )) as AsyncIterable<Buffer>) {
    if (head.byteLength < JPEG_MAGIC.byteLength)
      head = Buffer.concat([head, chunk]).subarray(0, JPEG_MAGIC.byteLength);
    size += chunk.byteLength;
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), size, jpeg: head.equals(JPEG_MAGIC) };
}

interface StoredMedia {
  path: string;
  size: number;
  sha256: string;
}

/**
 * This many uploads failing in a row means Storage itself is down: the
 * import fails instead of finishing as a history with no media.
 */
export const MAX_UPLOAD_FAILURES_IN_A_ROW = 5;

/**
 * Uploads each entry's object and sets the rows' paths. An upload that
 * fails (an error answer, a throw, its deadline) skips that entry: its
 * rows keep `media_missing` (a thumbnail: `thumb_path` null) and it is
 * never retried for another row. MAX_UPLOAD_FAILURES_IN_A_ROW failures
 * with no success between them end the import `storage_upload_failed`;
 * a zip error reading an entry always does (`WaHistoryZipError`). The
 * stored type is `safeStoredMime` of the backup's own claim, never the
 * claim itself. `check` runs before each entry is hashed and uploaded
 * (it throws once the run has been stopped). Returns how many uploads
 * failed.
 */
async function storeMedia(
  admin: WaHistoryAdmin,
  zip: ExtractorZip,
  rows: {
    row: WaHistoryRow;
    mediaEntry: string | null;
    thumbEntry: string | null;
  }[],
  folder: string,
  check: () => void
): Promise<number> {
  const stored = new Map<string, StoredMedia>();
  // An entry whose upload failed: skipped for every later row too.
  const failed = new Set<string>();
  // Two entries with the same bytes are one object: upload it once.
  const uploaded = new Set<string>();
  let failures = 0;
  let inARow = 0;
  /** The entry's object, uploaded once (null: it failed); type from `typeOf`. */
  const store = async (
    entry: string,
    typeOf: (jpeg: boolean) => string
  ): Promise<StoredMedia | null> => {
    let media = stored.get(entry);
    if (media) return media;
    if (failed.has(entry)) return null;
    check();
    const { sha256, size, jpeg } = await hashEntry(zip, entry);
    const path = `${folder}/${sha256}.${mediaExtension(entry)}`;
    if (!uploaded.has(path)) {
      let ok = false;
      let body: Readable | null = null;
      try {
        body = await zip.openMedia(entry);
        const { error } = await admin.storage
          .from(WA_HISTORY_MEDIA_BUCKET)
          .upload(path, body, { upsert: false, contentType: typeOf(jpeg) });
        ok = !error || isAlreadyExists(error);
      } catch (err) {
        // A broken bundle, not Storage: the import fails.
        if (err instanceof WaHistoryZipError) throw err;
      } finally {
        body?.destroy();
      }
      if (!ok) {
        failed.add(entry);
        failures++;
        if (++inARow >= MAX_UPLOAD_FAILURES_IN_A_ROW)
          throw new ImportFailure('storage_upload_failed');
        return null;
      }
      inARow = 0;
      uploaded.add(path);
    }
    media = { path, size, sha256 };
    stored.set(entry, media);
    return media;
  };
  for (const { row, mediaEntry, thumbEntry } of rows) {
    // A thumbnail the bundle lacks, or one that failed to upload, is not
    // an error and leaves media_missing alone: thumb_path just stays null.
    if (thumbEntry && zip.media.has(thumbEntry))
      row.thumb_path =
        (
          await store(thumbEntry, (jpeg) =>
            jpeg ? 'image/jpeg' : 'application/octet-stream'
          )
        )?.path ?? null;
    if (!mediaEntry) continue;
    if (!zip.media.has(mediaEntry)) {
      row.media_missing = true;
      continue;
    }
    const media = await store(mediaEntry, () => safeStoredMime(row.media_mime));
    if (!media) {
      row.media_missing = true;
      continue;
    }
    row.media_path = media.path;
    row.media_size = media.size;
    row.media_sha256 = media.sha256;
    row.media_missing = false;
  }
  return failures;
}

function codeOf(err: unknown): string {
  let code = 'internal';
  if (
    err instanceof ImportFailure ||
    err instanceof WaHistoryParseError ||
    err instanceof WaHistoryZipError ||
    err instanceof ExtractorPartError
  )
    code = err.code;
  return CODE_RE.test(code) ? code : 'internal';
}

export async function runImport(args: {
  admin: WaHistoryAdmin;
  accountId: string;
  contactId: string;
  importId: string;
  source: WaHistorySource;
  phoneDigits: string;
  key: string | null;
  config: ExtractorConfig;
  fetchImpl?: typeof fetch;
}): Promise<
  | { status: 'done'; counts: WaHistoryCounts }
  | { status: 'failed'; code: string }
> {
  // Nothing below reads `args` again: the key lives only in `key`.
  const { admin, accountId, contactId, importId, source, phoneDigits } = args;
  const { config, fetchImpl } = args;
  let key = args.key;
  const started = Date.now();
  const tag = `[wa-history] import=${importId}`;
  const staging = () => admin.storage.from(WA_HISTORY_STAGING_BUCKET);
  const prefix = stagingPrefix(accountId, importId);
  let zip: ExtractorZip | null = null;
  let dir: string | null = null;
  let result:
    | { status: 'done'; counts: WaHistoryCounts }
    | { status: 'failed'; code: string };
  const rpc = (fn: string, params: Record<string, unknown>) =>
    withDeadline(RPC_TIMEOUT_MS, (signal) =>
      admin.rpc(fn, params).abortSignal(signal)
    );
  // Aborted with the ImportFailure that ends the run: `stale` once a beat
  // says the import is no longer running, `timeout` after RUN_MAX_MS.
  const stop = new AbortController();
  const check = () => {
    if (stop.signal.aborted) throw stop.signal.reason;
  };
  /** Set once the run finishes its import itself (done or failed). */
  let closing = false;
  const beat = () => {
    rpc('wa_history_import_heartbeat', { p_import: importId }).then(
      ({ data, error }) => {
        if (error) console.error(`${tag} heartbeat code=heartbeat_failed`);
        // Only an exact false: null (an older function) means running.
        // Not once the run is closing: a beat that lands after its own
        // finish also answers false, and is no stop.
        else if (data === false && !stop.signal.aborted && !closing) {
          console.error(`${tag} stopped code=stale`);
          stop.abort(new ImportFailure('stale'));
        }
      },
      (err: unknown) => console.error(`${tag} heartbeat code=${codeOf(err)}`)
    );
  };
  // Taken here, released last in `finally`: only by the run that took it.
  const owner = !importActive;
  if (owner) importActive = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  try {
    if (!owner) throw new ImportFailure('busy');
    beat();
    heartbeat = setInterval(beat, HEARTBEAT_MS);
    heartbeat.unref();
    deadline = setTimeout(() => {
      if (stop.signal.aborted) return;
      console.error(`${tag} stopped code=timeout`);
      stop.abort(new ImportFailure('timeout'));
    }, RUN_MAX_MS);
    deadline.unref();

    // Exact sizes: the extractor sends each part with a fixed length.
    const { data: listed, error: listError } = await withDeadline(
      RPC_TIMEOUT_MS,
      (signal) => staging().list(prefix, { limit: 100 }, { signal })
    );
    check();
    if (listError || !listed)
      throw new ImportFailure('staging_download_failed');
    const sizes = new Map<string, number>();
    for (const o of listed) {
      const size = o.metadata?.size;
      if (typeof size === 'number' && size >= 0) sizes.set(o.name, size);
    }
    const part = (name: StagedPart): ExtractorFilePart | null => {
      const size = sizes.get(name);
      if (size === undefined) return null;
      return {
        size,
        open: async () => {
          const { data, error } = await withDeadline(
            RPC_TIMEOUT_MS,
            (signal) =>
              staging()
                .download(`${prefix}/${name}`, {}, { signal })
                .asStream(),
            () => new ExtractorPartError('timeout')
          );
          if (error || !data)
            throw new ExtractorPartError('staging_download_failed');
          return data as ReadableStream<Uint8Array>;
        },
      };
    };
    const backup = part('backup');
    if (!backup) throw new ImportFailure('staging_download_failed');

    check();
    const extracted = await extractHistory(
      {
        source,
        phone: phoneDigits,
        key,
        backup,
        keyFile: part('key_file'),
        waDb: part('wa_db'),
        media: part('media'),
      },
      { config, fetchImpl, signal: stop.signal }
    );
    key = null; // dropped: nothing after this needs it
    // Ours first (so `finally` removes it), then a stop wins over the
    // extractor's own code (an abort reads as unreachable/bad_response).
    if (extracted.ok) dir = extracted.dir;
    check();
    if (!extracted.ok) throw new ImportFailure(extracted.code);
    console.info(`${tag} extracted ms=${Date.now() - started}`);

    zip = await readExtractorZip(extracted.zipPath);
    const { chats, calls } = parseExtracted(zip, phoneDigits);
    const messages = chats.flatMap((c) => c.messages);

    const uploadFailed = await storeMedia(
      withUploadDeadline(admin),
      zip,
      messages,
      `account-${accountId}/wa-history/${contactId}`,
      check
    );
    const rows = [...messages.map((m) => m.row), ...calls];

    let inserted = 0;
    let duplicate = 0;
    for (const batch of batchRows(rows)) {
      check();
      const { data, error } = await rpc('wa_history_messages_add', {
        p_import: importId,
        p_rows: batch,
      });
      if (error) throw new ImportFailure('insert_failed');
      const r = (data ?? {}) as { inserted?: unknown; duplicate?: unknown };
      inserted += typeof r.inserted === 'number' ? r.inserted : 0;
      duplicate += typeof r.duplicate === 'number' ? r.duplicate : 0;
    }

    const counts: WaHistoryCounts = {
      message_count: rows.length,
      inserted_count: inserted,
      duplicate_count: duplicate,
      media_count: rows.filter((r) => r.media_path !== null).length,
      media_missing_count: rows.filter((r) => r.media_missing).length,
      chat_name: chats.find((c) => c.chatName)?.chatName ?? null,
    };
    check();
    closing = true;
    const { error: finishError } = await rpc('wa_history_import_finish', {
      p_import: importId,
      p_status: 'done',
      p_error: null,
      p_counts: counts,
      p_sha256: zip.chatSha256,
    });
    if (finishError) throw new ImportFailure('internal');
    console.info(
      `${tag} done rows=${counts.message_count} inserted=${inserted} duplicate=${duplicate} media=${counts.media_count} media_missing=${counts.media_missing_count} upload_failed=${uploadFailed} ms=${Date.now() - started}`
    );
    result = { status: 'done', counts };
  } catch (err) {
    key = null;
    closing = true;
    const code = codeOf(err);
    console.error(`${tag} failed code=${code} ms=${Date.now() - started}`);
    try {
      const { error } = await rpc('wa_history_import_finish', {
        p_import: importId,
        p_status: 'failed',
        p_error: code,
        p_counts: {},
        p_sha256: null,
      });
      if (error) console.error(`${tag} finish failed code=finish_failed`);
    } catch {
      console.error(`${tag} finish failed code=finish_threw`);
    }
    result = { status: 'failed', code };
  } finally {
    clearInterval(heartbeat);
    clearTimeout(deadline);
    try {
      zip?.close();
    } catch {
      console.error(`${tag} cleanup code=zip_close_failed`);
    }
    try {
      const { error } = await withDeadline(RPC_TIMEOUT_MS, () =>
        staging().remove(STAGED_PARTS.map((p) => `${prefix}/${p}`))
      );
      if (error) console.error(`${tag} cleanup code=staging_remove_failed`);
    } catch {
      console.error(`${tag} cleanup code=staging_remove_failed`);
    }
    if (dir) {
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        console.error(`${tag} cleanup code=temp_remove_failed`);
      }
    }
    if (owner) importActive = false;
  }
  return result;
}
