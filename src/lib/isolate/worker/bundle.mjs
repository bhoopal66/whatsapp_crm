/**
 * A case file's PDF (assembly.ts): the cover, then every document. The
 * text it draws is already `asciiSafe`.
 */
import lib, { countPages, loadPdf } from './pdf-lib.mjs';
import { exifOrientation } from './exif.mjs';
import { drawFormValues } from './form-appearances.mjs';

const { PDFDocument, StandardFonts, degrees } = lib;

/** Every document's pages together. */
const MAX_BUILD_PAGES = 5000;
/** A4 at 600 dpi is 35 million; a PNG is expanded to some 9 bytes a pixel. */
const MAX_PNG_PIXELS = 40_000_000;

class Refused extends Error {
  constructor(refused, fileId, why) {
    super(refused);
    this.answer = { refused, fileId: fileId ?? null, why: why ?? null };
  }
}

/** The size a PNG claims is what its reader makes room for. */
function checkPng(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 24) return;
  if (v.getUint32(16) * v.getUint32(20) > MAX_PNG_PIXELS)
    throw new Refused('too_large');
}

/** By the bytes, not the stored MIME. */
function sniff(bytes) {
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  )
    return 'pdf';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'jpeg';
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return 'png';
  return null;
}
const A4 = [595.28, 841.89];
const MARGIN = 48;
const ROW_H = 16;
function fit(text, font, size, max) {
  let s = text;
  if (font.widthOfTextAtSize(s, size) <= max) return s;
  while (s.length > 1 && font.widthOfTextAtSize(`${s}...`, size) > max)
    s = s.slice(0, -1);
  return `${s}...`;
}
function drawCover(doc, info, manifest, font, bold) {
  const cols = { pos: MARGIN, name: MARGIN + 40, pages: 430, sha: 475 };
  const nameWidth = cols.pages - cols.name - 8;
  let page = doc.addPage(A4);
  let y = A4[1] - MARGIN;
  const text = (s, x, size = 10, f = font) =>
    page.drawText(s, { x, y, size, font: f });
  text(`Case file ${info.caseRef}`, MARGIN, 18, bold);
  y -= 28;
  const lines = [
    ['Case reference', info.caseRef],
    ['Customer reference', info.customerRef ?? '-'],
    ['Bank', info.bankCode ?? '-'],
    ['Product', info.product ?? '-'],
    ['Built', info.builtDay],
    ['Version', String(info.version)],
    ['Contents', info.merged ? 'Index and every document' : 'Index only'],
  ];
  for (const [label, value] of lines) {
    text(label, MARGIN, 10, bold);
    page.drawText(fit(value, font, 10, A4[0] - MARGIN - 170), {
      x: MARGIN + 130,
      y,
      size: 10,
      font,
    });
    y -= ROW_H;
  }
  y -= ROW_H;
  const header = () => {
    text('#', cols.pos, 10, bold);
    text('Document', cols.name, 10, bold);
    text('Pages', cols.pages, 10, bold);
    text('SHA-256', cols.sha, 10, bold);
    y -= ROW_H;
  };
  header();
  for (const e of manifest) {
    if (y < MARGIN) {
      page = doc.addPage(A4);
      y = A4[1] - MARGIN;
      header();
    }
    text(String(e.position), cols.pos);
    page.drawText(fit(e.renamedName ?? e.docKey, font, 10, nameWidth), {
      x: cols.name,
      y,
      size: 10,
      font,
    });
    text(e.pages === null ? '-' : String(e.pages), cols.pages);
    text(e.sha256.slice(0, 12), cols.sha);
    y -= ROW_H;
  }
}
async function appendDocument(doc, bytes, fileId, count) {
  const kind = sniff(bytes);
  if (kind === 'pdf') {
    const src = await loadPdf(bytes);
    // Before anything walks it: see countPages.
    count.pages += countPages(src, MAX_BUILD_PAGES);
    if (count.pages > MAX_BUILD_PAGES) throw new Refused('too_large');
    try {
      if (!drawFormValues(src)) count.partlyRead.push(fileId);
    } catch (err) {
      // pdf-lib's message may quote a value: only the kind of error.
      throw new Refused('form', fileId, err instanceof Error ? err.name : '-');
    }
    const pages = await doc.copyPages(src, src.getPageIndices());
    for (const p of pages) doc.addPage(p);
    return;
  }
  if (kind === 'jpeg' || kind === 'png') {
    if (kind === 'png') checkPng(bytes);
    const img =
      kind === 'jpeg' ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
    const page = doc.addPage(A4);
    const boxW = A4[0] - 2 * MARGIN;
    const boxH = A4[1] - 2 * MARGIN;
    const turn = kind === 'jpeg' ? exifOrientation(bytes) : 1;
    const sideways = turn === 6 || turn === 8;
    const scale = sideways
      ? Math.min(boxW / img.height, boxH / img.width)
      : Math.min(boxW / img.width, boxH / img.height);
    const width = img.width * scale;
    const height = img.height * scale;
    // The box it fills on the page, and the corner it is turned about.
    const w = sideways ? height : width;
    const h = sideways ? width : height;
    const x = (A4[0] - w) / 2;
    const y = (A4[1] - h) / 2;
    page.drawImage(img, {
      x: turn === 3 || turn === 8 ? x + w : x,
      y: turn === 3 || turn === 6 ? y + h : y,
      width,
      height,
      rotate: degrees(
        turn === 3 ? 180 : turn === 6 ? -90 : turn === 8 ? 90 : 0
      ),
    });
    return;
  }
  throw new Refused('file', fileId);
}
async function renderPdf(info, manifest, documents, count) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setCreationDate(info.builtAt);
  doc.setModificationDate(info.builtAt);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  drawCover(doc, info, manifest, font, bold);
  if (info.merged)
    for (const d of documents) {
      await appendDocument(doc, d.bytes, d.fileId, count);
    }
  return doc.save();
}

export async function run({ info, manifest, documents }) {
  const count = { pages: 0, partlyRead: [] };
  try {
    const bytes = await renderPdf(info, manifest, documents, count);
    return { bytes, partlyRead: count.partlyRead };
  } catch (err) {
    if (err instanceof Refused)
      return { ...err.answer, partlyRead: count.partlyRead };
    throw err;
  }
}
