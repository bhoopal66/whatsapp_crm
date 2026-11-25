/**
 * pdf-lib, in its one-file build, and the two things it leaves to its
 * caller: how far a stream may expand, and that a page tree is a tree.
 */
import { createRequire } from 'node:module';

const lib = createRequire(import.meta.url)('pdf-lib/dist/pdf-lib.min.js');
export default lib;

const { PDFArray, PDFDict, PDFName, PDFRef } = lib;

/** More nodes or levels than any producer writes. */
const MAX_NODES = 50_000;
const MAX_DEPTH = 100;

export class PageTreeError extends Error {
  constructor(kind) {
    super(kind);
    this.name = 'PageTreeError';
  }
}

/**
 * The pages of a document, counted before pdf-lib walks them: its own walk
 * visits a node once per path to it, so 45 nodes that each list the next
 * one twice are 2^45 visits. A node reached twice is not a tree.
 */
export function countPages(doc, maxPages) {
  const seen = new Set();
  let pages = 0;
  const root = doc.catalog.get(PDFName.of('Pages'));
  const stack = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (node instanceof PDFRef) {
      if (seen.has(node)) throw new PageTreeError('shared');
      seen.add(node);
    }
    const dict = doc.context.lookup(node);
    if (!(dict instanceof PDFDict)) throw new PageTreeError('broken');
    if (!(node instanceof PDFRef)) {
      if (seen.has(dict)) throw new PageTreeError('shared');
      seen.add(dict);
    }
    if (seen.size > MAX_NODES || depth > MAX_DEPTH)
      throw new PageTreeError('too_large');
    const kids = dict.lookup(PDFName.of('Kids'));
    // As pdf-lib tells them apart when it reads the file.
    if (dict instanceof lib.PDFPageLeaf || !(kids instanceof PDFArray)) {
      if (dict instanceof lib.PDFPageTree || depth === 0)
        throw new PageTreeError('broken');
      pages += 1;
      if (pages > maxPages) throw new PageTreeError('too_many_pages');
      continue;
    }
    if (kids.size() > MAX_NODES) throw new PageTreeError('too_large');
    for (let i = kids.size() - 1; i >= 0; i--)
      stack.push({ node: kids.get(i), depth: depth + 1 });
  }
  return pages;
}

/**
 * What one stream may inflate to while a file is READ: the object and
 * cross-reference streams, which pdf-lib expands whole. Page content and
 * pictures are copied as they are, never expanded.
 */
const MAX_STREAM_BYTES = 64 * 1024 * 1024;

let capped = false;
function capStreams(context) {
  if (capped) return;
  capped = true;
  // DecodeStream is not exported: it is the parent of every decoder.
  const probe = lib.decodePDFRawStream(
    lib.PDFRawStream.of(
      context.obj({ Filter: 'FlateDecode' }),
      Uint8Array.of(0x78, 0x9c, 3, 0, 0, 0, 0, 1)
    )
  );
  let proto = Object.getPrototypeOf(probe);
  while (proto && !Object.hasOwn(proto, 'ensureBuffer'))
    proto = Object.getPrototypeOf(proto);
  if (!proto) throw new Error('pdf-lib: no DecodeStream.ensureBuffer');
  const real = proto.ensureBuffer;
  proto.ensureBuffer = function (requested) {
    if (requested > MAX_STREAM_BYTES) throw new RangeError('stream too large');
    return real.call(this, requested);
  };
}

export async function loadPdf(bytes, options) {
  capStreams(lib.PDFContext.create());
  return lib.PDFDocument.load(bytes, options);
}
