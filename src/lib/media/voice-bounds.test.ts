import { describe, expect, it } from 'vitest';

import { mayDecode, opusPacketSamples, voiceBounds } from './voice-bounds';
import * as f from './voice-bounds.fixture';

const seconds = (b: Uint8Array) => voiceBounds(b)?.seconds ?? null;
const ok = (b: Uint8Array) => mayDecode(voiceBounds(b), b.length);

describe('opusPacketSamples', () => {
  it('reads frame size and count from the TOC', () => {
    expect(opusPacketSamples(9 << 3, 0, 10)).toBe(960);
    expect(opusPacketSamples((11 << 3) | 1, 0, 10)).toBe(5760);
    expect(opusPacketSamples((13 << 3) | 2, 0, 10)).toBe(1920);
    expect(opusPacketSamples((31 << 3) | 3, 0xc6, 2)).toBe(5760);
    expect(opusPacketSamples(16 << 3, 0, 1)).toBe(120);
    // Empty, no count byte, no frames, over 120 ms.
    expect(opusPacketSamples(0, 0, 0)).toBe(0);
    expect(opusPacketSamples(0xff, 0, 1)).toBe(0);
    expect(opusPacketSamples(0xff, 0, 2)).toBe(0);
    expect(opusPacketSamples(0xff, 7, 2)).toBe(0);
  });
});

describe('Ogg', () => {
  it('admits a normal note with its length', () => {
    const b = f.oggFile(f.repeat(250, f.speech));
    expect(seconds(b)).toBeCloseTo(5, 1);
    expect(ok(b)).toBe(true);
  });

  it('refuses the 50 KB bomb, whatever its granule claims', () => {
    const b = f.oggFile(f.repeat(16_600, f.bombPacket), { granule: 48_000 });
    expect(b.length).toBeLessThan(55_000);
    expect(seconds(b)).toBeCloseTo(1992, 0);
    expect(ok(b)).toBe(false);
  });

  it('counts every logical stream', () => {
    const one = f.oggFile(f.repeat(4000, f.bombPacket));
    const two = f.oggFile(f.repeat(4000, f.bombPacket), { serial: 8 });
    expect(ok(one)).toBe(true);
    expect(seconds(f.join(one, two))).toBeCloseTo(960, 0);
    expect(ok(f.join(one, two))).toBe(false);
  });

  it('holds stereo to the PCM limit', () => {
    const p = f.repeat(2700, f.bombPacket); // 324 s
    expect(ok(f.oggFile(p))).toBe(true);
    expect(ok(f.oggFile(p, { channels: 2 }))).toBe(false);
  });

  it('does not know a damaged, hidden or multichannel stream', () => {
    const b = f.oggFile(f.repeat(250, f.speech));
    // A wrong checksum makes a demuxer look for pages inside the page.
    const bad = b.slice();
    bad[bad.length - 1] ^= 1;
    expect(seconds(bad)).toBeNull();
    expect(seconds(b.slice(0, -1))).toBeNull();
    expect(seconds(f.join(b, [0]))).toBeNull();
    expect(seconds(f.oggFile([[0xff, 0]]))).toBeNull();
    expect(seconds(f.oggFile([[]]))).toBeNull();
    expect(
      seconds(f.oggFile(f.repeat(9, f.speech), { channels: 6 }))
    ).toBeNull();
    expect(seconds(f.oggFile(f.repeat(9, f.speech), { family: 1 }))).toBeNull();
    const vorbis = f.oggPage(2, 1, [[1, ...f.repeat(29, () => 0)]]);
    expect(seconds(vorbis)).toBeNull();
    // Audio after the end of its own stream.
    expect(seconds(f.join(b, f.oggPage(0, 7, [f.speech()])))).toBeNull();
  });

  it('stays linear on 8 MB of empty packets', () => {
    const page = f.oggPage(0, 7, f.repeat(255, f.bombPacket));
    const head = f.oggFile([]);
    const n = Math.floor((8 * 1024 * 1024 - head.length) / page.length);
    const b = new Uint8Array(head.length + n * page.length);
    b.set(head);
    for (let i = 0; i < n; i++) b.set(page, head.length + i * page.length);
    const start = performance.now();
    expect(ok(b)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('WebM', () => {
  it('counts plain and laced blocks', () => {
    const plain = f.repeat(250, () => f.simpleBlock(f.speech()));
    expect(seconds(f.webmFile(plain))).toBeCloseTo(5, 1);
    expect(ok(f.webmFile(plain))).toBe(true);
    const two = [...f.speech(), ...f.speech()];
    const xiph = f.simpleBlock([1, 6, ...two], 0x82);
    const fixed = f.simpleBlock([1, ...two], 0x84);
    const ebml = f.simpleBlock([1, 0x86, ...two], 0x86);
    for (const laced of [xiph, fixed, ebml])
      expect(seconds(f.webmFile(f.repeat(125, () => laced)))).toBeCloseTo(5, 1);
  });

  it('refuses a laced bomb and an encoded, foreign or damaged track', () => {
    const body = [255, ...f.repeat(256, f.bombPacket).flat()];
    const bomb = f.webmFile(f.repeat(40, () => f.simpleBlock(body, 0x84)));
    expect(bomb.length).toBeLessThan(25_000);
    expect(seconds(bomb)).toBeCloseTo(1229, 0);
    expect(ok(bomb)).toBe(false);
    const one = [f.simpleBlock(f.speech())];
    expect(seconds(f.webmFile(one))).not.toBeNull();
    expect(seconds(f.webmFile(one, { extra: f.contentEncodings }))).toBeNull();
    expect(seconds(f.webmFile(one, { codec: 'A_AAC_' }))).toBeNull();
    expect(seconds(f.webmFile(one).slice(0, -1))).toBeNull();
    expect(seconds(f.webmFile([...one, f.join([0xa5, 0x80])]))).toBeNull();
  });
});

describe('MP3, AAC, WAV, MP4', () => {
  it('counts MP3 frames, and decodes only what is nothing else', () => {
    const b = f.join(...f.repeat(250, f.mp3Frame));
    expect(seconds(b)).toBeCloseTo(6, 5);
    expect(ok(b)).toBe(true);
    expect(seconds(b.slice(0, -1))).toBeNull();
    const adts = b.slice();
    adts.set(f.join(f.adtsFrame(), f.adtsFrame()), 300);
    expect(ok(adts)).toBe(false);
    const mov = b.slice();
    mov.set([0x6d, 0x6f, 0x6f, 0x76], 4);
    expect(ok(mov)).toBe(false);
  });

  it('knows the length of ADTS, WAV and MP4 but never decodes them', () => {
    const adts = f.join(...f.repeat(250, () => f.adtsFrame(200)));
    expect(seconds(adts)).toBeCloseTo(5.33, 2);
    const wav = f.wavFile(new Uint8Array(96_000));
    expect(seconds(wav)).toBe(1);
    const m4a = f.mp4File(441, 1024);
    expect(seconds(m4a)).toBeCloseTo(10.24, 2);
    // stts claims a hundredth of what the samples hold.
    expect(seconds(f.mp4File(441, 10))).toBeCloseTo(10.24, 2);
    // ... and, the other way, more.
    expect(seconds(f.mp4File(441, 2048))).toBeCloseTo(20.48, 2);
    for (const b of [adts, wav, m4a]) expect(ok(b)).toBe(false);
  });

  it('does not know anything else', () => {
    expect(voiceBounds(new Uint8Array(0))).toBeNull();
    expect(voiceBounds(new Uint8Array(64))).toBeNull();
    expect(
      voiceBounds(
        f.join(
          Array.from('fLaC', (c) => c.charCodeAt(0)),
          new Uint8Array(60)
        )
      )
    ).toBeNull();
    for (const b of [f.mp4File(10, 1024), f.wavFile([1, 2]), f.webmFile([])])
      for (let n = 0; n < b.length; n++) voiceBounds(b.slice(0, n)); // no throw
  });
});
