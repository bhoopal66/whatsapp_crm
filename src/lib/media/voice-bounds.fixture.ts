// Voice-note bytes for tests: real containers around made-up packets.

const join = (...parts: ArrayLike<number>[]) =>
  Uint8Array.from(parts.flatMap((p) => Array.from(p)));
const text = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const le = (v: number, n: number) =>
  Array.from({ length: n }, (_, i) => Math.floor(v / 256 ** i) % 256);
const be = (v: number, n: number) => le(v, n).reverse();

function crc(b: Uint8Array): number {
  let c = 0;
  for (const x of b) {
    c = (c ^ (x << 24)) >>> 0;
    for (let i = 0; i < 8; i++)
      c = (c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1) >>> 0;
  }
  return c;
}

/** One Ogg page of whole packets (each under 255 bytes). */
export function oggPage(
  flags: number,
  serial: number,
  packets: ArrayLike<number>[],
  granule = 0
): Uint8Array {
  const page = join(
    text('OggS'),
    [0, flags],
    le(granule, 8),
    le(serial, 4),
    le(0, 4),
    le(0, 4),
    [packets.length],
    packets.map((p) => p.length),
    ...packets
  );
  page.set(le(crc(page), 4), 22);
  return page;
}

export const opusHeadBytes = (channels = 1, family = 0, preSkip = 312) =>
  join(
    text('OpusHead'),
    [1, channels],
    le(preSkip, 2),
    le(48_000, 4),
    [0, 0],
    [family]
  );
const tags = join(text('OpusTags'), le(1, 4), [0x61], le(0, 4));

/** An Ogg/Opus file of `packets`, 200 a page. */
export function oggFile(
  packets: ArrayLike<number>[],
  { serial = 7, channels = 1, family = 0, granule = 0 } = {}
): Uint8Array {
  const pages = [
    oggPage(2, serial, [opusHeadBytes(channels, family)]),
    oggPage(0, serial, [tags]),
  ];
  for (let i = 0; i < packets.length; i += 200)
    pages.push(
      oggPage(
        i + 200 >= packets.length ? 4 : 0,
        serial,
        packets.slice(i, i + 200),
        granule
      )
    );
  return join(...pages);
}

/** 20 ms SILK wideband, as a phone records it. */
export const speech = () => [(9 << 3) | 0, 1, 2, 3, 4, 5];
/** Six empty 20 ms frames: 120 ms of audio in two bytes. */
export const bombPacket = () => [(31 << 3) | 3, 6];
export const repeat = <T>(n: number, make: () => T) =>
  Array.from({ length: n }, make);

const el = (id: number[], body: ArrayLike<number>) =>
  join(id, [0x08 | 0, ...be(body.length, 4)], body);
const unknown = (id: number[]) => join(id, [0x01, ...repeat(7, () => 255)]);

/** WebM/Opus as MediaRecorder writes it: unknown-size segment, cluster. */
export function webmFile(
  blocks: ArrayLike<number>[],
  { extra = [] as number[], codec = 'A_OPUS' } = {}
): Uint8Array {
  const entry = join(
    el([0xd7], [1]),
    el([0x83], [2]),
    el([0x86], text(codec)),
    el([0x63, 0xa2], opusHeadBytes()),
    el([0xe1], el([0x9f], [1])),
    extra
  );
  return join(
    el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], text('webm'))),
    unknown([0x18, 0x53, 0x80, 0x67]),
    el([0x15, 0x49, 0xa9, 0x66], []),
    el([0x16, 0x54, 0xae, 0x6b], el([0xae], entry)),
    unknown([0x1f, 0x43, 0xb6, 0x75]),
    el([0xe7], [0]),
    ...blocks
  );
}
export const simpleBlock = (body: ArrayLike<number>, flags = 0x80) =>
  el([0xa3], join([0x81, 0, 0, flags], body));
export const contentEncodings = Array.from(el([0x6d, 0x80], [0]));

const box = (type: string, ...parts: ArrayLike<number>[]) => {
  const body = join(...parts);
  return join(be(body.length + 8, 4), text(type), body);
};

/** One AAC track of `samples`, whose stts claims `delta` each. */
export function mp4File(samples: number, delta: number, rate = 44_100) {
  return join(
    box('ftyp', text('M4A '), be(0, 4)),
    box(
      'moov',
      box(
        'trak',
        box(
          'mdia',
          box('mdhd', be(0, 12), be(rate, 4), be(0, 8)),
          box('hdlr', be(0, 8), text('soun'), be(0, 12)),
          box(
            'minf',
            box(
              'stbl',
              box(
                'stsd',
                be(1, 8),
                be(36, 4),
                text('mp4a'),
                be(0, 16),
                be(1, 2),
                be(16, 2),
                be(0, 4),
                be(rate, 2),
                be(0, 2)
              ),
              box('stts', be(0, 4), be(1, 4), be(samples, 4), be(delta, 4)),
              box('stsz', be(0, 4), be(9, 4), be(samples, 4))
            )
          )
        )
      )
    )
  );
}

/** Silent mono MPEG-1 Layer III, 48 kHz, 32 kbps: 96 bytes, 24 ms. */
export const mp3Frame = () => join([0xff, 0xfb, 0x14, 0xc0], be(0, 92));
/** ADTS, mono 48 kHz, `length` bytes. */
export const adtsFrame = (length = 11) =>
  join(
    [0xff, 0xf1, 0x4c, 0x40 | (length >> 11), (length >> 3) & 255],
    [((length & 7) << 5) | 0x1f, 0xfc],
    be(0, length - 7)
  );

export function wavFile(data: ArrayLike<number>, rate = 48_000) {
  return join(
    text('RIFF'),
    le(data.length + 36, 4),
    text('WAVEfmt '),
    le(16, 4),
    le(1, 2),
    le(1, 2),
    le(rate, 4),
    le(rate * 2, 4),
    le(2, 2),
    le(16, 2),
    text('data'),
    le(data.length, 4),
    data
  );
}
export { join };
