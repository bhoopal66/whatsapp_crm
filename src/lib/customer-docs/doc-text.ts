// Reads the text of a customer's file locally, with free system tools
// and no AI: a PDF's text layer through `pdftotext`, and OCR through
// `tesseract` for photos and for scanned PDFs (page 1 rendered by
// `pdftoppm`). The NAS copier uses it to tell what kind of document a
// customer sent.
//
// The worker (scripts/customer-docs-worker.mjs) loads this file with
// plain Node type stripping, so it imports only `node:` built-ins and
// uses only erasable TypeScript (see nas-worker.ts).
//
// Rules that keep a customer's document where it belongs:
// - Bytes go in on stdin and text comes out on stdout: no temporary
//   file ever holds a customer's document.
// - The tools' stderr is discarded, never logged or returned: it can
//   quote document text.
// - Children get a fixed environment, never process.env: the worker's
//   own environment holds the service-role key.
// - No exported async function throws or rejects; failure is null.

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export type RunResult =
  | { ok: true; stdout: Uint8Array }
  | { ok: false; reason: 'missing' | 'timeout' | 'too-large' | 'failed' };

export type Run = (
  cmd: string,
  args: readonly string[],
  input: Uint8Array,
  opts: { timeoutMs: number; maxOutputBytes: number }
) => Promise<RunResult>;

// OMP_THREAD_LIMIT=1: tesseract otherwise starts a thread per core, and
// the copier shares the host with production.
const CHILD_ENV = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  LANG: 'C.UTF-8',
  OMP_THREAD_LIMIT: '1',
};

export function makeRun(): Run {
  return (cmd, args, input, opts) =>
    new Promise<RunResult>((resolve) => {
      let settled = false;
      let child: Child | undefined;

      const settle = (result: RunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!result.ok && child && child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
        }
        resolve(result);
      };

      // Every settle runs after this line (events fire asynchronously),
      // so the timer always exists by the time settle clears it.
      const timer = setTimeout(() => {
        settle({ ok: false, reason: 'timeout' });
      }, opts.timeoutMs);

      try {
        child = spawnChild(cmd, args);
      } catch {
        settle({ ok: false, reason: 'failed' });
        return;
      }
      const proc = child;

      const chunks: Buffer[] = [];
      let size = 0;

      proc.on('error', (err: NodeJS.ErrnoException) => {
        settle({
          ok: false,
          reason: err.code === 'ENOENT' ? 'missing' : 'failed',
        });
      });
      proc.on('close', (code, signal) => {
        if (code === 0 && signal === null) {
          settle({ ok: true, stdout: new Uint8Array(Buffer.concat(chunks)) });
        } else {
          settle({ ok: false, reason: 'failed' });
        }
      });

      proc.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > opts.maxOutputBytes) {
          settle({ ok: false, reason: 'too-large' });
          return;
        }
        chunks.push(chunk);
      });
      proc.stdout.on('error', () => {
        settle({ ok: false, reason: 'failed' });
      });

      // A child that exits without reading all of stdin (`true`, or a
      // tool that refuses the file early) makes the write fail with
      // EPIPE. Its exit status decides the result, so the stdin error
      // itself is swallowed rather than allowed to crash the worker.
      proc.stdin.on('error', () => {});
      proc.stdin.end(
        Buffer.from(input.buffer, input.byteOffset, input.byteLength)
      );
    });
}

type Child = ChildProcessByStdio<Writable, Readable, null>;

function spawnChild(cmd: string, args: readonly string[]): Child {
  return spawn(cmd, [...args], {
    stdio: ['pipe', 'pipe', 'ignore'],
    // ProcessEnv requires NODE_ENV (Next's typing); the child must not
    // get one, so the fixed object is cast rather than widened.
    env: CHILD_ENV as unknown as NodeJS.ProcessEnv,
    shell: false,
  });
}

export type FileKind = 'pdf' | 'jpeg' | 'png' | 'webp' | 'tiff' | 'bmp' | 'gif';

function startsWith(bytes: Uint8Array, magic: readonly number[], at = 0) {
  if (bytes.length < at + magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[at + i] !== magic[i]) return false;
  }
  return true;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// BITMAPCOREHEADER, BITMAPINFOHEADER and its later versions. "BM" alone
// is too weak a signature: plenty of text files start with it.
const BMP_DIB_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

// Magic bytes only, never the MIME type or the file name: both come from
// the sender.
export function sniffKind(bytes: Uint8Array): FileKind | null {
  // Readers accept a PDF header anywhere in the first 1024 bytes, and
  // some generators put junk before it.
  const pdfWindow = Math.min(bytes.length, 1024);
  for (let i = 0; i + PDF_MAGIC.length <= pdfWindow; i++) {
    if (startsWith(bytes, PDF_MAGIC, i)) return 'pdf';
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(bytes, PNG_MAGIC)) return 'png';
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && // RIFF
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8) // WEBP
  ) {
    return 'webp';
  }
  if (
    startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) ||
    startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])
  ) {
    return 'tiff';
  }
  if (
    startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return 'gif';
  }
  if (startsWith(bytes, [0x42, 0x4d]) && bytes.length >= 18) {
    const dib =
      bytes[14] | (bytes[15] << 8) | (bytes[16] << 16) | (bytes[17] << 24);
    if (BMP_DIB_SIZES.has(dib)) return 'bmp';
  }
  return null;
}

function be16(bytes: Uint8Array, at: number) {
  return (bytes[at] << 8) | bytes[at + 1];
}

function be32(bytes: Uint8Array, at: number) {
  return (
    bytes[at] * 0x1000000 +
    ((bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3])
  );
}

function dims(width: number, height: number) {
  return width > 0 && height > 0 ? { width, height } : null;
}

// The declared size of a PNG or JPEG, read from its header so a
// decompression bomb is refused before any decoder sees it. Other kinds,
// and anything truncated or malformed, give null.
export function imageDimensions(
  bytes: Uint8Array
): { width: number; height: number } | null {
  if (startsWith(bytes, PNG_MAGIC)) {
    // IHDR is always the first chunk: length(4) "IHDR" width height.
    if (bytes.length < 24) return null;
    if (!startsWith(bytes, [0x49, 0x48, 0x44, 0x52], 12)) return null;
    return dims(be32(bytes, 16), be32(bytes, 20));
  }
  if (startsWith(bytes, [0xff, 0xd8])) {
    let at = 2;
    while (at < bytes.length) {
      if (bytes[at] !== 0xff) return null;
      // Any number of 0xFF fill bytes may precede a marker.
      while (at < bytes.length && bytes[at] === 0xff) at++;
      if (at >= bytes.length) return null;
      const marker = bytes[at];
      at++;
      // Standalone markers carry no length.
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      // End of image or start of scan before any frame header.
      if (marker === 0xd9 || marker === 0xda) return null;
      if (at + 2 > bytes.length) return null;
      const length = be16(bytes, at);
      if (length < 2) return null;
      // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof) {
        // length(2) precision(1) height(2) width(2)
        if (at + 7 > bytes.length) return null;
        return dims(be16(bytes, at + 5), be16(bytes, at + 3));
      }
      at += length;
    }
    return null;
  }
  return null;
}

export interface DocTextOptions {
  run?: Run;
  ocrLangs?: string;
  /**
   * Tesseract page segmentation mode, an integer 0-13 (1 = automatic with
   * orientation detection). Anything else is ignored: no `--psm`.
   */
  psm?: number;
}

const DEFAULT_LANGS = 'eng+ara';
// A language list goes on tesseract's command line; anything else is
// refused rather than passed through.
const LANGS_RE = /^[a-z_]+(\+[a-z_]+)*$/;

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
// A text layer with fewer letters than this is a scan with a stamp or a
// page number on it, not a document's text.
const MIN_PDF_TEXT_LETTERS = 40;

const PDFTOTEXT = { timeoutMs: 20_000, maxOutputBytes: 2 * 1024 * 1024 };
const PDFTOPPM = { timeoutMs: 30_000, maxOutputBytes: 40 * 1024 * 1024 };
const TESSERACT = { timeoutMs: 60_000, maxOutputBytes: 1024 * 1024 };

let defaultRun: Run | undefined;

function runOf(opts: DocTextOptions | undefined): Run {
  if (opts?.run) return opts.run;
  defaultRun ??= makeRun();
  return defaultRun;
}

function langsOf(opts: DocTextOptions | undefined): string {
  const langs = opts?.ocrLangs;
  return typeof langs === 'string' && LANGS_RE.test(langs)
    ? langs
    : DEFAULT_LANGS;
}

function psmArgs(opts: DocTextOptions | undefined): string[] {
  const psm = opts?.psm;
  return typeof psm === 'number' &&
    Number.isInteger(psm) &&
    psm >= 0 &&
    psm <= 13
    ? ['--psm', String(psm)]
    : [];
}

// Non-fatal: a stray invalid byte becomes U+FFFD instead of losing the
// whole page.
const decoder = new TextDecoder('utf-8', { fatal: false });

function textOf(result: RunResult): string | null {
  if (!result.ok) return null;
  const text = decoder.decode(result.stdout).trim();
  return text === '' ? null : text;
}

// The run is injected and may be anything, so even a throwing one ends
// in null rather than a rejection.
async function safely<T>(work: () => Promise<T | null>): Promise<T | null> {
  try {
    return await work();
  } catch {
    return null;
  }
}

export function pdfText(
  bytes: Uint8Array,
  opts?: DocTextOptions
): Promise<string | null> {
  return safely(async () =>
    textOf(
      await runOf(opts)(
        'pdftotext',
        ['-f', '1', '-l', '3', '-enc', 'UTF-8', '-q', '-', '-'],
        bytes,
        PDFTOTEXT
      )
    )
  );
}

async function tesseract(
  image: Uint8Array,
  opts: DocTextOptions | undefined
): Promise<string | null> {
  return textOf(
    await runOf(opts)(
      'tesseract',
      ['stdin', 'stdout', '-l', langsOf(opts), ...psmArgs(opts)],
      image,
      TESSERACT
    )
  );
}

export function ocrPdfFirstPage(
  bytes: Uint8Array,
  opts?: DocTextOptions
): Promise<string | null> {
  return safely(async () => {
    // -scale-to bounds the longer side, so the page image stays small
    // whatever size the PDF declares.
    const page = await runOf(opts)(
      'pdftoppm',
      ['-f', '1', '-l', '1', '-scale-to', '2400', '-gray', '-png', '-q', '-'],
      bytes,
      PDFTOPPM
    );
    if (!page.ok || page.stdout.length === 0) return null;
    return tesseract(page.stdout, opts);
  });
}

export function ocrImage(
  bytes: Uint8Array,
  opts?: DocTextOptions
): Promise<string | null> {
  return safely(async () => {
    if (bytes.length > MAX_IMAGE_BYTES) return null;
    // A decompression bomb (a tiny file declaring a huge canvas) must
    // never reach tesseract's decoder.
    // Only PNG and JPEG headers are read, so any other kind has no known
    // size and is not OCR'd at all.
    const size = imageDimensions(bytes);
    if (!size || size.width * size.height > MAX_IMAGE_PIXELS) return null;
    return tesseract(bytes, opts);
  });
}

export type DocText = { text: string; source: 'pdf-text' | 'ocr' };

function countLetters(text: string, enough: number): number {
  const letter = /\p{L}/gu;
  let count = 0;
  while (count < enough && letter.exec(text) !== null) count++;
  return count;
}

/** True when a PDF's text layer is real text, not a stamp on a scan. */
export function hasTextLayer(text: string): boolean {
  return countLetters(text, MIN_PDF_TEXT_LETTERS) >= MIN_PDF_TEXT_LETTERS;
}

export function extractDocText(
  bytes: Uint8Array,
  opts?: DocTextOptions
): Promise<DocText | null> {
  return safely(async (): Promise<DocText | null> => {
    const kind = sniffKind(bytes);
    if (kind === null) return null;
    if (kind === 'pdf') {
      const text = await pdfText(bytes, opts);
      if (text !== null && hasTextLayer(text)) {
        return { text, source: 'pdf-text' };
      }
      const ocr = await ocrPdfFirstPage(bytes, opts);
      if (ocr !== null) return { text: ocr, source: 'ocr' };
      // OCR found nothing: a short text layer is still better than none.
      return text !== null ? { text, source: 'pdf-text' } : null;
    }
    const ocr = await ocrImage(bytes, opts);
    return ocr !== null ? { text: ocr, source: 'ocr' } : null;
  });
}
