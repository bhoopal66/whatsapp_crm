import { describe, expect, it } from 'vitest';

import { imagePixels, peekBody } from './image-pixels';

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
      'AVIF',
      bytes(
        u32(16),
        'ftypavif',
        u32(0),
        u32(20),
        'ispe',
        u32(0),
        u32(40000),
        u32(30000)
      ),
      1_200_000_000,
    ],
  ])('%s', (_name, file, pixels) => {
    expect(imagePixels(file)).toBe(pixels);
  });

  it.each([
    ['nothing', new Uint8Array()],
    ['text', bytes('hello world, this is text')],
    ['a cut PNG', bytes([0x89], 'PNG\r\n\x1a\n', u32(13), 'IH')],
    [
      'a JPEG without a frame',
      bytes([0xff, 0xd8, 0xff, 0xda], new Array(20).fill(0)),
    ],
    [
      'a JPEG with a zero segment',
      bytes([0xff, 0xd8, 0xff, 0xe0, 0, 0], new Array(20).fill(0)),
    ],
  ])('%s is unknown', (_name, file) => {
    expect(imagePixels(file)).toBeNull();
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
