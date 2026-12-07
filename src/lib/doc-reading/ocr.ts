/**
 * Local OCR for a customer's picture: Tesseract (tesseract.js, WASM, in
 * a worker thread of its own) with English and Arabic. Server only.
 *
 * The picture is first checked and normalised with sharp: at most
 * OCR_MAX_INPUT_PIXELS (a decompression bomb is refused before it is
 * decoded), turned upright by its EXIF, grey, and scaled so the longest
 * side is at most OCR_MAX_SIDE (Tesseract's time grows with the area).
 * One worker per call, terminated after it, so nothing of one customer's
 * file stays for the next; a wall clock of OCR_TIMEOUT_MS stops it.
 *
 * Language data: TESSERACT_LANG_PATH (a directory or an http(s) URL
 * holding eng.traineddata.gz and ara.traineddata.gz, or the files without
 * .gz in a directory), read at call time; unset = the copy shipped with
 * the app (`@tesseract.js-data/eng` and `/ara`, dependencies traced into
 * the standalone build), else the library's default CDN. Shipping it
 * means a locked-down server (no route to jsdelivr) reads documents with
 * no setting at all. `ensureLangData` puts both, unzipped, in TESSERACT_CACHE_PATH (else
 * a private 0700 directory of this process) BEFORE a worker starts: tesseract.js never
 * settles the worker it is starting when it cannot fetch the data, so a
 * failed download inside it would leave a thread running for good. With
 * the files in its cache it fetches nothing.
 *
 * Never throws: a failure is a reason code. The text is never logged.
 */
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readCapped } from './enhance';

export const OCR_LANGS = 'eng+ara';
export const OCR_LANG_CODES = ['eng', 'ara'] as const;
/**
 * The shipped copy of a language's data: the npm package the library's
 * CDN serves, installed as a dependency (same `4.0.0_best_int` models).
 */
export const bundledLangDir = (lang: string, cwd: string = process.cwd()) =>
  join(cwd, 'node_modules', '@tesseract.js-data', lang, '4.0.0_best_int');

/**
 * Where one language's data is read from: the configured path, else the
 * shipped copy when it is there, else the CDN. Pure, for the test.
 */
export function langSource(
  langPath: string | undefined,
  lang: string,
  bundledExists: boolean,
  cwd: string = process.cwd()
): { kind: 'url' | 'dir'; at: string } {
  if (langPath)
    return /^https?:\/\//i.test(langPath)
      ? { kind: 'url', at: langPath }
      : { kind: 'dir', at: langPath.replace(/^file:\/\//i, '') };
  if (bundledExists) return { kind: 'dir', at: bundledLangDir(lang, cwd) };
  return { kind: 'url', at: DEFAULT_LANG_URL(lang) };
}

/** The library's own default (LSTM-only, integer models). */
export const DEFAULT_LANG_URL = (lang: string) =>
  `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0_best_int`;
const LANG_FETCH_MS = 60_000;
const LANG_MAX_BYTES = 40 * 1024 * 1024;
/** The most one language's data may be once unzipped. */
const LANG_UNZIPPED_MAX_BYTES = 128 * 1024 * 1024;
export const OCR_TIMEOUT_MS = 30_000;
export const OCR_MAX_INPUT_PIXELS = 40_000_000;
export const OCR_MAX_SIDE = 3000;
export const OCR_MAX_INPUT_BYTES = 20 * 1024 * 1024;
/**
 * An enhanced copy (the sidecar's own PNG, from an input it capped at
 * 12 MP) is up to 4x on each side: let it be decoded so it can be scaled
 * down to OCR_MAX_SIDE like any picture, instead of refused.
 */
export const ENHANCED_MAX_INPUT_PIXELS = 200_000_000;
export const ENHANCED_MAX_INPUT_BYTES = 64 * 1024 * 1024;

export interface InputLimits {
  maxInputPixels: number;
  maxInputBytes: number;
}
export const ORIGINAL_LIMITS: InputLimits = {
  maxInputPixels: OCR_MAX_INPUT_PIXELS,
  maxInputBytes: OCR_MAX_INPUT_BYTES,
};
export const ENHANCED_LIMITS: InputLimits = {
  maxInputPixels: ENHANCED_MAX_INPUT_PIXELS,
  maxInputBytes: ENHANCED_MAX_INPUT_BYTES,
};
/** The most text one picture contributes. */
export const OCR_TEXT_CAP = 60_000;

export type OcrResult =
  | { ok: true; text: string }
  | {
      ok: false;
      reason:
        | 'too_large'
        | 'not_an_image'
        | 'timeout'
        | 'ocr_failed'
        | 'no_language_data';
    };

/**
 * Where the language data comes from and is cached, from the environment.
 * No TESSERACT_CACHE_PATH means a private directory of this process's own
 * (`privateCacheDir`), never a fixed name in the shared temp directory:
 * another local user could create that name first, or plant a link in
 * it, and have Tesseract read their file (CodeQL, PR #59).
 */
export function ocrPathsFromEnv(
  env: Record<string, string | undefined> = process.env
): { langPath?: string; cachePath?: string } {
  const langPath = env.TESSERACT_LANG_PATH?.trim() || undefined;
  const cachePath = env.TESSERACT_CACHE_PATH?.trim() || undefined;
  return { langPath, cachePath };
}

let privateDir: Promise<string> | null = null;

/** A fresh 0700 directory (mkdtemp), made once per process. */
function privateCacheDir(): Promise<string> {
  privateDir ??= mkdtemp(join(tmpdir(), 'wacrm-tesseract-')).catch((err) => {
    privateDir = null;
    throw err;
  });
  return privateDir;
}

const ready = new Set<string>();

// Bounded: a small download must not unpack into all the memory there is
// (gunzipSync throws past the limit, and no data is kept).
const unzip = (b: Uint8Array): Uint8Array =>
  b[0] === 0x1f && b[1] === 0x8b
    ? new Uint8Array(
        gunzipSync(b, { maxOutputLength: LANG_UNZIPPED_MAX_BYTES })
      )
    : b;

async function fetchLang(base: string, lang: string): Promise<Uint8Array> {
  const res = await fetch(
    `${base.replace(/\/+$/, '')}/${lang}.traineddata.gz`,
    {
      signal: AbortSignal.timeout(LANG_FETCH_MS),
      redirect: 'follow',
    }
  );
  if (!res.ok) throw new Error(`language data: HTTP ${res.status}`);
  // Read under the cap, not after it: a wrong or hostile address must not
  // make the app buffer an unbounded body before the size is checked.
  const buf = await readCapped(res, LANG_MAX_BYTES);
  if (!buf) throw new Error('language data too large');
  return buf;
}

async function readLocalLang(dir: string, lang: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(join(dir, `${lang}.traineddata.gz`)));
  } catch {
    return new Uint8Array(await readFile(join(dir, `${lang}.traineddata`)));
  }
}

/**
 * Both languages' data unzipped in the cache directory, fetched or copied
 * once per process. Returns the cache directory, or null when any of it cannot be had (no worker is
 * started then). Never throws.
 */
export async function ensureLangData(
  paths: { langPath?: string; cachePath?: string } = ocrPathsFromEnv()
): Promise<string | null> {
  try {
    let cachePath = paths.cachePath;
    if (cachePath) await mkdir(cachePath, { recursive: true, mode: 0o700 });
    else cachePath = await privateCacheDir();
    const key = `${paths.langPath ?? ''}\n${cachePath}`;
    if (ready.has(key)) return cachePath;
    for (const lang of OCR_LANG_CODES) {
      const target = join(cachePath, `${lang}.traineddata`);
      try {
        await access(target);
        continue;
      } catch {
        // Not cached yet.
      }
      let bundled = false;
      if (!paths.langPath) {
        try {
          await access(join(bundledLangDir(lang), `${lang}.traineddata.gz`));
          bundled = true;
        } catch {
          // Not shipped (a trimmed install): the CDN.
        }
      }
      const src = langSource(paths.langPath, lang, bundled);
      const raw =
        src.kind === 'url'
          ? await fetchLang(src.at, lang)
          : await readLocalLang(src.at, lang);
      const data = unzip(raw);
      if (data.byteLength < 1024) throw new Error('language data too small');
      // Whole or not at all: a half-written file would be read as data.
      // Exclusive create, owner-only: a file or link already at this name
      // (planted, or left by a crash) is never written through.
      const tmp = `${target}.${process.pid}.tmp`;
      await unlink(tmp).catch(() => {});
      await writeFile(tmp, data, { flag: 'wx', mode: 0o600 });
      await rename(tmp, target);
    }
    ready.add(key);
    return cachePath;
  } catch (err) {
    console.error(
      '[doc-reading] Tesseract language data unavailable:',
      err instanceof Error ? err.message : 'error'
    );
    return null;
  }
}

/** A picture made ready for OCR, or why it cannot be. */
export async function normaliseForOcr(
  bytes: Uint8Array,
  limits: InputLimits = ORIGINAL_LIMITS
): Promise<
  | { ok: true; png: Buffer }
  | { ok: false; reason: 'too_large' | 'not_an_image' }
> {
  if (bytes.byteLength === 0 || bytes.byteLength > limits.maxInputBytes)
    return { ok: false, reason: 'too_large' };
  try {
    const { default: sharp } = await import('sharp');
    const png = await sharp(Buffer.from(bytes), {
      limitInputPixels: limits.maxInputPixels,
      failOn: 'error',
    })
      .rotate()
      .resize({
        width: OCR_MAX_SIDE,
        height: OCR_MAX_SIDE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .grayscale()
      .png()
      .toBuffer();
    return { ok: true, png };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    return {
      ok: false,
      reason: /pixel limit/i.test(msg) ? 'too_large' : 'not_an_image',
    };
  }
}

/** Collapses OCR's runs of spaces and blank lines; keeps line breaks. */
export function tidyOcrText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, OCR_TEXT_CAP);
}

export async function ocrImage(
  bytes: Uint8Array,
  opts: { timeoutMs?: number; limits?: InputLimits } = {}
): Promise<OcrResult> {
  const image = await normaliseForOcr(bytes, opts.limits);
  if (!image.ok) return image;
  const cachePath = await ensureLangData(ocrPathsFromEnv());
  if (!cachePath) return { ok: false, reason: 'no_language_data' };
  let worker: { terminate(): Promise<unknown> } | null = null;
  // Set once the call is over: a worker that finishes starting after a
  // timeout stops itself instead of running on.
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { createWorker } = await import('tesseract.js');
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(
        () => resolve('timeout'),
        opts.timeoutMs ?? OCR_TIMEOUT_MS
      );
    });
    const work = (async () => {
      const w = await createWorker(OCR_LANGS, undefined, {
        // Read from the cache ensureLangData filled; nothing is fetched.
        cachePath,
        // Without one, a failed job (language data that cannot be
        // fetched) is rethrown outside any promise and ends the process.
        errorHandler: () => undefined,
      });
      if (over) {
        await w.terminate().catch(() => undefined);
        return '';
      }
      worker = w;
      const { data } = await w.recognize(image.png);
      return data.text ?? '';
    })();
    const out = await Promise.race([work, timeout]);
    if (out === 'timeout') {
      void work.catch(() => undefined);
      return { ok: false, reason: 'timeout' };
    }
    return { ok: true, text: tidyOcrText(out) };
  } catch {
    return { ok: false, reason: 'ocr_failed' };
  } finally {
    over = true;
    if (timer) clearTimeout(timer);
    const w = worker as { terminate(): Promise<unknown> } | null;
    if (w) await w.terminate().catch(() => undefined);
  }
}
