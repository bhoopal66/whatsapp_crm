/**
 * The text a judgment may read of a stored desk file: the PDF's text
 * layer of its first pages (no OCR, so an image or a scan has none).
 * Bytes are read inside the app and never leave it; only the masked,
 * clipped text reaches the port. Never throws: an unreadable file is
 * `{ readable: false }` and the questions that need text are not asked.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { extractPdfPages } from '@/lib/ai/extract-text';
import {
  readDocumentBytes,
  type CaseFilesStorage,
  type DocumentBytesSource,
} from '@/lib/case-files/bytes';

export interface DocText {
  readable: boolean;
  /** First page, raw (masked later, by the caller). */
  firstPage: string;
  /** First two pages joined (J8 reads labels that may sit on page 2). */
  firstPages: string;
}

export const NO_TEXT: DocText = {
  readable: false,
  firstPage: '',
  firstPages: '',
};

const LIMITS = { maxPages: 100, maxChars: 500_000, timeoutMs: 3000 } as const;
const MAX_BYTES = 10 * 1024 * 1024;
/** Below this many characters the first page is taken for a scan. */
const MIN_CHARS = 40;

export async function textOfBytes(
  bytes: Uint8Array,
  mime: string | null
): Promise<DocText> {
  if (mime !== 'application/pdf' || bytes.byteLength > MAX_BYTES)
    return NO_TEXT;
  try {
    const pages = await extractPdfPages(bytes, LIMITS);
    const tidy = (t: string) =>
      t
        .replace(/[^\S\n]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    const firstPage = tidy(pages[0] ?? '');
    if (firstPage.replace(/\s/g, '').length < MIN_CHARS) return NO_TEXT;
    return {
      readable: true,
      firstPage,
      firstPages: tidy(pages.slice(0, 2).join('\n')),
    };
  } catch {
    return NO_TEXT;
  }
}

export async function readStoredText(
  db: Pick<SupabaseClient, 'storage'>,
  bucket: string,
  path: string,
  mime: string | null
): Promise<DocText> {
  if (mime !== 'application/pdf') return NO_TEXT;
  try {
    const { data, error } = await db.storage.from(bucket).download(path);
    if (error || !data) return NO_TEXT;
    return textOfBytes(new Uint8Array(await data.arrayBuffer()), mime);
  } catch {
    return NO_TEXT;
  }
}

/**
 * A customer document's text (a tray document, migration 250): its
 * 'case-files' copy or its public chat-media object, read inside this
 * install only (case-files/bytes.ts never fetches an arbitrary URL).
 * Never throws.
 */
export async function readDocumentText(
  storage: CaseFilesStorage,
  doc: DocumentBytesSource,
  mime: string | null
): Promise<DocText> {
  if (mime !== 'application/pdf') return NO_TEXT;
  try {
    const bytes = await readDocumentBytes(doc, { storage });
    return bytes ? textOfBytes(bytes, mime) : NO_TEXT;
  } catch {
    return NO_TEXT;
  }
}
