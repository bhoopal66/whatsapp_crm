import { countPages, loadPdf } from './pdf-lib.mjs';

/** The page count; 0 for an encrypted file. */
export async function run({ bytes, maxPages }) {
  const doc = await loadPdf(bytes, {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  return { pages: doc.isEncrypted ? 0 : countPages(doc, maxPages) };
}
