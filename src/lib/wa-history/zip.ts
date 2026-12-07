/**
 * Reads the extractor sidecar's answer zip (`chat.json`, `manifest.json`,
 * `calls.json`, `media/<path>`), refusing anything that could escape or exhaust: an
 * absolute name, a `..` segment, a backslash or NUL in a name, a symlink
 * (unix mode in the external attributes), a duplicate name, an encrypted
 * entry, more than ZIP_MAX_ENTRIES entries, a chat.json over
 * CHAT_JSON_MAX_BYTES or a calls.json over CALLS_JSON_MAX_BYTES, and media
 * that would expand past MEDIA_ENTRY_MAX_BYTES for one entry or
 * MEDIA_TOTAL_MAX_BYTES for all (`too_large`). yauzl checks every entry's bytes against its
 * declared size (`validateEntrySizes`). Nothing is ever extracted to
 * disk: media is streamed entry by entry. Every refusal is a code.
 */
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

import yauzl from 'yauzl';

export const ZIP_MAX_ENTRIES = 200_000;
/**
 * About 150,000 messages of one chat. chat.json is parsed whole inside the
 * shared app process (heap ≈ 2.7× the text, the event loop blocked while
 * it parses), so this stays well under what one request may cost.
 */
export const CHAT_JSON_MAX_BYTES = 64 * 1024 ** 2;
export const MANIFEST_MAX_BYTES = 64 * 1024 ** 2;
export const CALLS_JSON_MAX_BYTES = 64 * 1024 ** 2;
/**
 * One `media/` entry (WhatsApp's own file limit) and all of them together
 * (what the sidecar's work area can hold): each entry is streamed to
 * Storage, so these bound what one bundle can write there. Checked on the
 * declared size, which yauzl holds the real bytes to.
 */
export const MEDIA_ENTRY_MAX_BYTES = 2 * 1024 ** 3;
export const MEDIA_TOTAL_MAX_BYTES = 8 * 1024 ** 3;

export type WaHistoryZipCode =
  | 'bad_zip'
  | 'unsafe_entry'
  | 'duplicate_entry'
  | 'too_many_entries'
  | 'chat_too_large'
  | 'calls_too_large'
  | 'too_large'
  | 'missing_chat'
  | 'bad_manifest';

export class WaHistoryZipError extends Error {
  constructor(readonly code: WaHistoryZipCode) {
    super(code);
    this.name = 'WaHistoryZipError';
  }
}

export interface ExtractorManifest {
  upstream: string | null;
  jids: string[];
  messages: number | null;
  mediaFound: number | null;
  mediaMissing: string[];
}

export interface ZipMediaInfo {
  /** The entry name, `media/<path>` (= `ParsedMessage.mediaEntry`). */
  name: string;
  /** Declared uncompressed size; the stream is checked against it. */
  size: number;
}

export interface ExtractorZip {
  /**
   * chat.json and calls.json (as sent, a JSON list of call objects; null
   * when absent) as text, handed over once: the zip drops its references,
   * so the text dies with the caller's parse instead of living as long as
   * the zip. A second call throws `bad_zip`.
   */
  takeJson(): { chatJson: string; callsJson: string | null };
  /** sha256 (hex) of chat.json's bytes. */
  chatSha256: string;
  manifest: ExtractorManifest;
  /** Keyed by entry name, `media/<path>`. */
  media: Map<string, ZipMediaInfo>;
  /** One media entry's bytes, size-checked by yauzl. */
  openMedia(name: string): Promise<Readable>;
  close(): void;
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** Whether an entry name is safe to treat as a relative path. */
export function isSafeEntryName(name: string): boolean {
  if (name === '' || name.includes('\0') || name.includes('\\')) return false;
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false;
  return !name.split('/').includes('..');
}

function yauzlCode(err: unknown): WaHistoryZipCode {
  const msg = err instanceof Error ? err.message : '';
  // yauzl's own name checks (validateFileName) and size checks.
  return /^(invalid characters in fileName|absolute path|invalid relative path)/.test(
    msg
  )
    ? 'unsafe_entry'
    : 'bad_zip';
}

async function readCapped(
  stream: Readable,
  cap: number,
  over: WaHistoryZipCode
): Promise<{ buf: Buffer; sha256: string }> {
  const hash = createHash('sha256');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > cap) {
      stream.destroy();
      throw new WaHistoryZipError(over);
    }
    hash.update(chunk);
    chunks.push(chunk);
  }
  return { buf: Buffer.concat(chunks), sha256: hash.digest('hex') };
}

function parseManifest(text: string): ExtractorManifest {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new WaHistoryZipError('bad_manifest');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    throw new WaHistoryZipError('bad_manifest');
  const m = doc as Record<string, unknown>;
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  return {
    upstream: typeof m.upstream === 'string' ? m.upstream : null,
    jids: strings(m.jids),
    messages: num(m.messages),
    mediaFound: num(m.media_found),
    mediaMissing: strings(m.media_missing),
  };
}

export async function readExtractorZip(
  path: string,
  limits: {
    maxEntries?: number;
    chatMaxBytes?: number;
    callsMaxBytes?: number;
    mediaEntryMaxBytes?: number;
    mediaTotalMaxBytes?: number;
  } = {}
): Promise<ExtractorZip> {
  const maxEntries = limits.maxEntries ?? ZIP_MAX_ENTRIES;
  const chatMax = limits.chatMaxBytes ?? CHAT_JSON_MAX_BYTES;
  const callsMax = limits.callsMaxBytes ?? CALLS_JSON_MAX_BYTES;
  const mediaEntryMax = limits.mediaEntryMaxBytes ?? MEDIA_ENTRY_MAX_BYTES;
  const mediaTotalMax = limits.mediaTotalMaxBytes ?? MEDIA_TOTAL_MAX_BYTES;
  let zip: yauzl.ZipFile;
  try {
    zip = await yauzl.openPromise(path, {
      lazyEntries: true,
      autoClose: false,
      decodeStrings: true,
      strictFileNames: true,
      validateEntrySizes: true,
    });
  } catch (err) {
    throw new WaHistoryZipError(yauzlCode(err));
  }
  try {
    if (zip.entryCount > maxEntries)
      throw new WaHistoryZipError('too_many_entries');
    const entries = new Map<string, yauzl.Entry>();
    let seen = 0;
    try {
      for await (const entry of zip.eachEntry()) {
        if (++seen > maxEntries)
          throw new WaHistoryZipError('too_many_entries');
        const name = entry.fileName;
        if (!isSafeEntryName(name)) throw new WaHistoryZipError('unsafe_entry');
        if (
          ((entry.externalFileAttributes >>> 16) & S_IFMT) === S_IFLNK ||
          entry.isEncrypted() ||
          !entry.canDecodeFileData()
        )
          throw new WaHistoryZipError('unsafe_entry');
        if (entries.has(name)) throw new WaHistoryZipError('duplicate_entry');
        entries.set(name, entry);
      }
    } catch (err) {
      if (err instanceof WaHistoryZipError) throw err;
      throw new WaHistoryZipError(yauzlCode(err));
    }

    const open = async (entry: yauzl.Entry): Promise<Readable> => {
      try {
        return await zip.openReadStreamPromise(entry);
      } catch (err) {
        throw new WaHistoryZipError(yauzlCode(err));
      }
    };
    const readEntry = async (
      name: string,
      cap: number,
      over: WaHistoryZipCode,
      missing: WaHistoryZipCode
    ) => {
      const entry = entries.get(name);
      if (!entry) throw new WaHistoryZipError(missing);
      if (entry.uncompressedSize > cap) throw new WaHistoryZipError(over);
      try {
        return await readCapped(await open(entry), cap, over);
      } catch (err) {
        if (err instanceof WaHistoryZipError) throw err;
        throw new WaHistoryZipError(yauzlCode(err));
      }
    };

    const chat = await readEntry(
      'chat.json',
      chatMax,
      'chat_too_large',
      'missing_chat'
    );
    const manifestRaw = await readEntry(
      'manifest.json',
      MANIFEST_MAX_BYTES,
      'bad_manifest',
      'bad_manifest'
    );
    // A sidecar older than its calls support sends no calls.json.
    const calls = entries.has('calls.json')
      ? await readEntry(
          'calls.json',
          callsMax,
          'calls_too_large',
          'calls_too_large'
        )
      : null;
    const media = new Map<string, ZipMediaInfo>();
    let mediaTotal = 0;
    for (const [name, entry] of entries)
      if (name.startsWith('media/') && !name.endsWith('/')) {
        const size = entry.uncompressedSize;
        mediaTotal += size;
        if (size > mediaEntryMax || mediaTotal > mediaTotalMax)
          throw new WaHistoryZipError('too_large');
        media.set(name, { name, size });
      }

    let json: { chatJson: string; callsJson: string | null } | null = {
      chatJson: chat.buf.toString('utf8'),
      callsJson: calls ? calls.buf.toString('utf8') : null,
    };
    return {
      takeJson: () => {
        const taken = json;
        if (!taken) throw new WaHistoryZipError('bad_zip');
        json = null;
        return taken;
      },
      chatSha256: chat.sha256,
      manifest: parseManifest(manifestRaw.buf.toString('utf8')),
      media,
      openMedia: async (name) => {
        const entry = media.has(name) ? entries.get(name) : undefined;
        if (!entry) throw new WaHistoryZipError('bad_zip');
        return open(entry);
      },
      close: () => zip.close(),
    };
  } catch (err) {
    zip.close();
    throw err;
  }
}
