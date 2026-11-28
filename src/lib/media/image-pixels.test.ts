import { describe, expect, it } from 'vitest';

import {
  IMAGE_HEAD_BYTES,
  imagePixels,
  peekBody,
  tooLargeToDraw,
} from './image-pixels';

const bytes = (...parts: (string | number[])[]) =>
  Uint8Array.from(
    parts.flatMap((p) =>
      typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p
    )
  );
const u32 = (n: number) => [
  n >>> 24,
  (n >>> 16) & 255,
  (n >>> 8) & 255,
  n & 255,
];
const u16 = (n: number) => [n >>> 8, n & 255];
const le16 = (n: number) => [n & 255, n >>> 8];
const le32 = (n: number) => [...u32(n)].reverse();
const u24le = (n: number) => [n & 255, (n >>> 8) & 255, n >>> 16];
/** An ISO-BMFF box: size, type, content. */
const box = (type: string, ...content: (string | number[])[]) => {
  const body = bytes(...content);
  return [...u32(8 + body.length), ...bytes(type), ...body];
};
/** A full box: version and flags before the content. */
const fullBox = (type: string, ...content: (string | number[])[]) =>
  box(type, [0, 0, 0, 0], ...content);
const ispe = (w: number, h: number) => fullBox('ispe', u32(w), u32(h));
const heif = (...after: number[][]) =>
  bytes(box('ftyp', 'avif', u32(0), 'mif1', 'miaf'), ...after);
/** A JPEG: `appBytes` of APP2 segments (a colour profile), then its frame. */
const jpeg = (appBytes: number, w: number, h: number) => {
  const parts: number[][] = [[0xff, 0xd8]];
  for (let left = appBytes; left > 0;) {
    const take = Math.min(left, 65533);
    parts.push([0xff, 0xe2, ...u16(take + 2)], new Array(take).fill(0x41));
    left -= take;
  }
  parts.push([0xff, 0xc0], u16(17), [8], u16(h), u16(w), [3]);
  parts.push(new Array(15).fill(0), [0xff, 0xd9]);
  return bytes(...parts);
};

describe('imagePixels', () => {
  it.each([
    [
      'PNG',
      bytes([0x89], 'PNG\r\n\x1a\n', u32(13), 'IHDR', u32(30000), u32(20000)),
      600_000_000,
    ],
    ['GIF', bytes('GIF89a', le16(640), le16(480)), 307_200],
    [
      'BMP',
      bytes('BM', new Array(16).fill(0), le32(100), le32(0xffffff38), [0, 0]),
      20_000,
    ],
    [
      'WebP VP8X',
      bytes(
        'RIFF',
        u32(0),
        'WEBPVP8X',
        u32(10),
        [0, 0, 0, 0],
        u24le(9999),
        u24le(9999)
      ),
      100_000_000,
    ],
    [
      'WebP VP8L',
      bytes(
        'RIFF',
        u32(0),
        'WEBPVP8L',
        u32(0),
        [0x2f],
        le32((99 << 14) | 199),
        new Array(9).fill(0)
      ),
      20_000,
    ],
    [
      'JPEG after a profile',
      bytes(
        [0xff, 0xd8, 0xff, 0xe2],
        u16(4),
        [1, 2],
        [0xff, 0xff, 0xc2],
        u16(17),
        [8],
        u16(5000),
        u16(4000),
        [3]
      ),
      20_000_000,
    ],
    [
      'BMP with an OS/2 core header',
      bytes(
        'BM',
        new Array(12).fill(0),
        le32(12),
        le16(640),
        le16(480),
        [1, 0, 24, 0]
      ),
      307_200,
    ],
    [
      'AVIF',
      heif(fullBox('meta', box('iprp', box('ipco', ispe(40000, 30000))))),
      1_200_000_000,
    ],
    [
      'AVIF: the largest ispe in ipco, not a chance match in its data',
      heif(
        fullBox(
          'meta',
          fullBox('hdlr', u32(0), 'pict', new Array(13).fill(0)),
          box('iprp', box('ipco', ispe(512, 512), ispe(1024, 768)))
        ),
        box('mdat', [1, 2, 3], 'ispe', u32(0), u32(65535), u32(65535))
      ),
      786_432,
    ],
  ])('%s', (_name, file, pixels) => {
    expect(imagePixels(file)).toBe(pixels);
  });

  it.each([
    ['nothing', new Uint8Array()],
    ['text', bytes('hello world, this is text')],
    ['SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg" width="99999"/>')],
    [
      'a video',
      bytes(box('ftyp', 'isom', u32(0), 'isom', 'mp41'), box('mdat', 'ispe')),
    ],
  ])('%s is not a picture a browser draws', (_name, file) => {
    expect(imagePixels(file)).toBeNull();
  });

  it.each([
    ['a cut PNG', bytes([0x89], 'PNG\r\n\x1a\n', u32(13), 'IH')],
    [
      'a JPEG without a frame',
      bytes([0xff, 0xd8, 0xff, 0xda], new Array(20).fill(0)),
    ],
    [
      'a JPEG with a zero segment',
      bytes([0xff, 0xd8, 0xff, 0xe0, 0, 0], new Array(20).fill(0)),
    ],
    [
      'a JPEG whose frame comes after 256 KB of profile',
      jpeg(300 * 1024, 65500, 65500).subarray(0, IMAGE_HEAD_BYTES),
    ],
    ['an AVIF without its properties', heif(box('mdat', 'ispe', u32(0)))],
    ['an ICO', bytes([0, 0, 1, 0, 1, 0, 0, 0], new Array(16).fill(0))],
    ['a TIFF', bytes('II*\0', le32(8), new Array(16).fill(0))],
    ['a JPEG XL', bytes([0xff, 0x0a], new Array(16).fill(0))],
  ])('%s is a picture of unknown size', (_name, file) => {
    expect(imagePixels(file)).toBe('unknown');
  });
});

describe('tooLargeToDraw', () => {
  it('refuses a picture that claims too much, or whose size it cannot read', () => {
    expect(tooLargeToDraw(jpeg(300 * 1024, 65500, 65500))).toBe(true);
    expect(tooLargeToDraw(jpeg(0, 65500, 65500))).toBe(true);
    expect(tooLargeToDraw(bytes('II*\0', le32(8), new Array(16).fill(0)))).toBe(
      true
    );
  });

  it('draws an ordinary photo, and bytes that are not a raster picture', () => {
    expect(tooLargeToDraw(jpeg(60 * 1024, 4000, 3000))).toBe(false);
    expect(
      tooLargeToDraw(bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'))
    ).toBe(false);
  });
});

describe('peekBody', () => {
  it('answers the first bytes and the whole body again', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of ['abc', 'defg', 'hi']) c.enqueue(bytes(p));
        c.close();
      },
    });
    const { head, body } = await peekBody(source, 5);
    expect(new TextDecoder().decode(head)).toBe('abcde');
    expect(await new Response(body).text()).toBe('abcdefghi');
  });

  it('copes with a body shorter than asked', async () => {
    const { head, body } = await peekBody(new Response('xy').body!, 100);
    expect(new TextDecoder().decode(head)).toBe('xy');
    expect(await new Response(body).text()).toBe('xy');
  });
});
