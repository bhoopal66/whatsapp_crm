import { decodeText, TextEncodingError } from '@/lib/csv/decode-text';
import { IsolateError, runIsolated } from '@/lib/isolate/isolate';
import { AiError } from './types';

/**
 * Turn an uploaded knowledge-base file into plain text for `chunkText`.
 *
 * PDFs go through `unpdf` (pdf.js packaged for Node/serverless, no
 * native deps). Everything else accepted here is already text. A
 * scanned PDF — images of pages, no text layer — extracts to nothing;
 * that is reported rather than silently saving an empty document,
 * because an empty document is indistinguishable from "the bot never
 * read it" once someone is debugging an unanswered question.
 */

/** 10 MB — well above any FAQ or product sheet, small enough to hold in memory. */
export const MAX_KNOWLEDGE_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * A 10 MB PDF can still hold far more than 10 MB of work: content
 * streams are compressed. So it is read in a thread of its own
 * (lib/isolate), page by page within these limits:
 *
 * - `maxPages`: a longer document is refused before any page is read.
 * - `maxChars`: text past it is refused rather than cut off, because a
 *   truncated manual would answer from its first half without anyone
 *   knowing the rest was never read. Split the file instead.
 * - `timeoutMs`: wall clock for the whole read, after which the thread is
 *   stopped, whatever it is doing.
 */
export interface PdfLimits {
  maxPages: number;
  maxChars: number;
  timeoutMs: number;
}

export const PDF_LIMITS: Readonly<PdfLimits> = {
  maxPages: 500,
  maxChars: 2_000_000,
  timeoutMs: 20_000,
};

const TEXT_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
]);

const TEXT_EXTENSIONS = /\.(txt|md|markdown|csv|json)$/i;

export function isSupportedKnowledgeFile(name: string, type: string): boolean {
  return (
    type === 'application/pdf' ||
    /\.pdf$/i.test(name) ||
    TEXT_TYPES.has(type) ||
    TEXT_EXTENSIONS.test(name)
  );
}

/** Every page's text, as unpdf's `extractText` joins it, within `limits`. */
async function extractPdfText(
  bytes: Uint8Array,
  limits: PdfLimits
): Promise<string> {
  // unpdf's own merge (`normalizeMergedText`), so the text is what
  // `extractText(…, { mergePages: true })` returned before.
  return (await extractPdfPages(bytes, limits))
    .join('\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

/**
 * Each page's raw text layer, within `limits` (no OCR: a scanned page is
 * an empty or near-empty string). Throws AiError `pdf_too_long` /
 * `pdf_timeout` like the knowledge-base path. The case reviewer (225)
 * uses the page count for its scanned-file rule.
 */
export async function extractPdfPages(
  bytes: Uint8Array,
  limits: PdfLimits
): Promise<string[]> {
  let out: { pages?: string[]; tooLong?: string; pageCount?: number };
  try {
    out = await runIsolated<typeof out>(
      'pdf-text',
      { bytes, maxPages: limits.maxPages, maxChars: limits.maxChars },
      {
        timeoutMs: limits.timeoutMs,
        heapMb: 512,
        externalMb: 384,
        maxInputBytes: MAX_KNOWLEDGE_UPLOAD_BYTES,
      }
    );
  } catch (err) {
    if (!(err instanceof IsolateError)) throw err;
    if (err.kind === 'timeout')
      throw new AiError(
        'Reading the PDF took too long. Split it into smaller files, or paste the text instead.',
        { code: 'pdf_timeout', status: 400 }
      );
    if (err.ours)
      throw new AiError('Too many files are being read. Try again shortly.', {
        code: 'pdf_busy',
        status: 503,
      });
    throw new AiError(
      'Could not read the PDF. It may be damaged or too complex.',
      { code: 'pdf_unreadable', status: 400 }
    );
  }
  if (out.tooLong === 'pages')
    throw new AiError(
      `The PDF has ${out.pageCount} pages; the limit is ${limits.maxPages}. Split it into smaller files.`,
      { code: 'pdf_too_long', status: 413 }
    );
  if (!out.pages)
    throw new AiError(
      `The PDF holds more than ${limits.maxChars} characters of text. Split it into smaller files.`,
      { code: 'pdf_too_long', status: 413 }
    );
  return out.pages;
}

/** `limits` overrides PDF_LIMITS (tests lower them). */
export async function extractKnowledgeText(
  name: string,
  type: string,
  bytes: ArrayBuffer,
  limits?: Partial<PdfLimits>
): Promise<string> {
  const isPdf = type === 'application/pdf' || /\.pdf$/i.test(name);
  let text: string;
  if (isPdf) {
    text = await extractPdfText(new Uint8Array(bytes), {
      ...PDF_LIMITS,
      ...limits,
    });
  } else {
    try {
      text = decodeText(new Uint8Array(bytes));
    } catch (err) {
      if (!(err instanceof TextEncodingError)) throw err;
      throw new AiError(
        'Some letters in this file cannot be read. Save it as UTF-8 text (in Excel, "CSV UTF-8") and upload that.',
        { code: 'text_encoding', status: 400 }
      );
    }
  }

  // Collapse the whitespace pdf.js leaves between text runs while
  // keeping paragraph breaks, which the chunker splits on.
  const cleaned = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/(?<! ) +\n/g, '\n')
    .replace(/\n +/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!cleaned) {
    throw new AiError(
      isPdf
        ? 'The PDF has no selectable text — it looks like a scanned image. Paste the text instead.'
        : 'The file is empty.',
      { code: 'no_text', status: 400 }
    );
  }
  return cleaned;
}

/** "Bank account packages.pdf" → "Bank account packages". */
export function titleFromFilename(name: string): string {
  return (
    name
      .replace(/\.[^.]+$/, '')
      .replace(/[_-]+/g, ' ')
      .trim() || name
  );
}
