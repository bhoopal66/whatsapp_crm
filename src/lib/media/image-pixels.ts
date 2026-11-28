/**
 * How many pixels a picture claims, from the first bytes of the file. A
 * few kilobytes may claim a billion: the browser that draws it allocates
 * four bytes for each, and every reader of the chat draws it.
 */
export const MAX_DRAWN_PIXELS = 60_000_000;
/** Enough for a JPEG whose size comes after its colour profile. */
export const IMAGE_HEAD_BYTES = 256 * 1024;

/**
 * The pixels the picture claims; `'unknown'` for a format a browser draws
 * whose size is not in `head` (a JPEG whose frame comes after 256 KB of
 * segments, an ICO, TIFF or JPEG XL, which are not measured); null for
 * bytes that are none of those (text, SVG, which is drawn at its shown size).
 */
export type ClaimedPixels = number | 'unknown' | null;

/**
 * Whether a picture must not be drawn: it claims too many pixels, or it is
 * one a browser draws and its size cannot be read, which is as good as a
 * claim of a billion (fail closed). The one rule every drawn picture is
 * judged by.
 */
export function tooLargeToDraw(head: Uint8Array): boolean {
  const px = imagePixels(head);
  return px === 'unknown' || (px !== null && !(px <= MAX_DRAWN_PIXELS));
}

export function imagePixels(head: Uint8Array): ClaimedPixels {
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const n = head.byteLength;
  const ascii = (at: number, len: number) =>
    at + len <= n ? String.fromCharCode(...head.subarray(at, at + len)) : '';
  const u32 = (at: number) => (at + 4 <= n ? v.getUint32(at) : -1);
  if (u32(0) === 0x89504e47)
    return n >= 24 && ascii(12, 4) === 'IHDR'
      ? v.getUint32(16) * v.getUint32(20)
      : 'unknown';
  if (ascii(0, 4) === 'GIF8')
    return n >= 10 ? v.getUint16(6, true) * v.getUint16(8, true) : 'unknown';
  if (ascii(0, 2) === 'BM') {
    if (n < 18) return 'unknown';
    // OS/2 BITMAPCOREHEADER: 16-bit width and height; every later one 32-bit.
    if (v.getUint32(14, true) === 12)
      return n >= 22
        ? v.getUint16(18, true) * v.getUint16(20, true)
        : 'unknown';
    return n >= 26
      ? Math.abs(v.getInt32(18, true)) * Math.abs(v.getInt32(22, true))
      : 'unknown';
  }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    if (n < 30) return 'unknown';
    switch (ascii(12, 4)) {
      case 'VP8X': {
        const u24 = (at: number) =>
          head[at] | (head[at + 1] << 8) | (head[at + 2] << 16);
        return (u24(24) + 1) * (u24(27) + 1);
      }
      case 'VP8L': {
        const bits = v.getUint32(21, true);
        return ((bits & 0x3fff) + 1) * (((bits >>> 14) & 0x3fff) + 1);
      }
      case 'VP8 ':
        return (
          (v.getUint16(26, true) & 0x3fff) * (v.getUint16(28, true) & 0x3fff)
        );
    }
    return 'unknown';
  }
  if (n >= 2 && v.getUint16(0) === 0xffd8) return jpegPixels(v, n);
  if (ascii(4, 4) === 'ftyp') return heifPixels(v, n, ascii);
  // Drawn by some browser, not measured here: ICO, CUR, TIFF, JPEG XL
  // (bare and boxed), JPEG 2000 (bare and boxed).
  const first = u32(0);
  if (
    first === 0x00000100 ||
    first === 0x00000200 ||
    first === 0x49492a00 ||
    first === 0x4d4d002a ||
    first === 0xff4fff51 ||
    (n >= 2 && v.getUint16(0) === 0xff0a) ||
    (first === 0x0000000c && (ascii(4, 4) === 'JXL ' || ascii(4, 4) === 'jP  '))
  )
    return 'unknown';
  return null;
}

function jpegPixels(v: DataView, n: number): ClaimedPixels {
  for (let at = 2; at + 9 < n;) {
    if (v.getUint8(at) !== 0xff) return 'unknown';
    const marker = v.getUint8(at + 1);
    if (marker === 0xff) {
      at += 1; // fill byte
      continue;
    }
    // Start of frame: C0–CF but not C4 (tables), C8, CC.
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    )
      return v.getUint16(at + 5) * v.getUint16(at + 7);
    if (marker === 0xd9 || marker === 0xda) return 'unknown';
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    const length = v.getUint16(at + 2);
    if (length < 2) return 'unknown';
    at += 2 + length;
  }
  return 'unknown';
}

/** Brands of an `ftyp` box that mark a still picture (AVIF, HEIF/HEIC). */
const HEIF_BRANDS = new Set([
  'avif',
  'avis',
  'heic',
  'heix',
  'heim',
  'heis',
  'hevc',
  'hevx',
  'mif1',
  'msf1',
  'mif2',
  'miaf',
]);

/**
 * AVIF / HEIF: the largest `ispe` (image size) property, read only where it
 * lives (meta → iprp → ipco), never from a chance match in the picture data.
 */
function heifPixels(
  v: DataView,
  n: number,
  ascii: (at: number, len: number) => string
): ClaimedPixels {
  // The boxes inside [from, to): their type and where their content runs.
  const boxes = (from: number, to: number) => {
    const out: { type: string; start: number; end: number }[] = [];
    for (let at = from; at + 8 <= to;) {
      let size = v.getUint32(at);
      let header = 8;
      if (size === 1) {
        if (at + 16 > to) break;
        const high = v.getUint32(at + 8);
        size = high ? Infinity : v.getUint32(at + 12);
        header = 16;
      } else if (size === 0) size = to - at;
      if (size < header) break;
      out.push({
        type: ascii(at + 4, 4),
        start: at + header,
        end: Math.min(at + size, to),
      });
      at += size;
    }
    return out;
  };
  const top = boxes(0, n);
  const ftyp = top[0];
  if (ftyp?.type !== 'ftyp') return 'unknown';
  let still = false;
  for (let at = ftyp.start; at + 4 <= ftyp.end; at += 4)
    if (at !== ftyp.start + 4 && HEIF_BRANDS.has(ascii(at, 4))) still = true;
  const meta = top.find((b) => b.type === 'meta');
  // meta is a full box: 4 bytes of version and flags before its children.
  const iprp =
    meta && boxes(meta.start + 4, meta.end).find((b) => b.type === 'iprp');
  const ipco =
    iprp && boxes(iprp.start, iprp.end).find((b) => b.type === 'ipco');
  let most: number | null = null;
  for (const b of ipco ? boxes(ipco.start, ipco.end) : []) {
    // ispe is a full box too: version and flags, then width and height.
    if (b.type !== 'ispe' || b.start + 12 > b.end) continue;
    const px = v.getUint32(b.start + 4) * v.getUint32(b.start + 8);
    if (most === null || px > most) most = px;
  }
  if (most !== null) return most;
  return still ? 'unknown' : null;
}

/** The first `want` bytes of a body and the whole body again. */
export async function peekBody(
  body: ReadableStream<Uint8Array>,
  want: number
): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let have = 0;
  let ended = false;
  while (have < want) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    chunks.push(value);
    have += value.byteLength;
  }
  const head = new Uint8Array(Math.min(have, want));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, head.byteLength - at);
    head.set(part, at);
    at += part.byteLength;
    if (at === head.byteLength) break;
  }
  return {
    head,
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        const held = chunks.shift();
        if (held) return controller.enqueue(held);
        if (ended) return controller.close();
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    }),
  };
}
