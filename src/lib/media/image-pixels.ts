/**
 * How many pixels a picture claims, from the first bytes of the file. A
 * few kilobytes may claim a billion: the browser that draws it allocates
 * four bytes for each, and every reader of the chat draws it. Null when
 * the format is not one a browser draws, or the header is not in `head`.
 */
export const MAX_DRAWN_PIXELS = 60_000_000;
/** Enough for a JPEG whose size comes after its colour profile. */
export const IMAGE_HEAD_BYTES = 256 * 1024;

export function imagePixels(head: Uint8Array): number | null {
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const n = head.byteLength;
  const ascii = (at: number, len: number) =>
    at + len <= n ? String.fromCharCode(...head.subarray(at, at + len)) : '';
  if (n >= 24 && v.getUint32(0) === 0x89504e47 && ascii(12, 4) === 'IHDR')
    return v.getUint32(16) * v.getUint32(20);
  if (n >= 10 && ascii(0, 4) === 'GIF8')
    return v.getUint16(6, true) * v.getUint16(8, true);
  if (n >= 26 && ascii(0, 2) === 'BM')
    return Math.abs(v.getInt32(18, true)) * Math.abs(v.getInt32(22, true));
  if (n >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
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
    return null;
  }
  if (n >= 4 && v.getUint16(0) === 0xffd8) return jpegPixels(v, n);
  // AVIF / HEIF: the largest `ispe` (image size) property.
  if (n >= 12 && ascii(4, 4) === 'ftyp') {
    let most: number | null = null;
    for (let at = 12; at + 16 <= n; at++) {
      if (v.getUint32(at) !== 0x69737065) continue; // 'ispe'
      const px = v.getUint32(at + 8) * v.getUint32(at + 12);
      if (most === null || px > most) most = px;
    }
    return most;
  }
  return null;
}

function jpegPixels(v: DataView, n: number): number | null {
  for (let at = 2; at + 9 < n;) {
    if (v.getUint8(at) !== 0xff) return null;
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
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    const length = v.getUint16(at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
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
