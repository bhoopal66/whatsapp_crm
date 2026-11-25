/**
 * How much audio a voice note really holds, read from its container
 * before anything is decoded.
 *
 * `decodeAudioData` turns a whole file into float PCM in one go, and a
 * compressed file says almost nothing about how much that is: 50 KB of
 * Opus packets holding empty frames is half an hour of sound, 350 MB of
 * PCM, in the tab of everyone who opens the chat. So the player decodes
 * only what `mayDecode` admits, on a length counted here from the frames
 * themselves. A length the file merely declares (a granule position, an
 * `mdhd`) is the sender's claim and is never used to make a note shorter.
 *
 * `null` means "not known": an unknown container or codec, or anything
 * malformed. The parsers are strict on purpose. A browser's demuxer
 * resynchronises over damage, so a file that leaves room for two readings
 * could show a short one here and a long one there. Every parser is one
 * forward pass with no recursion, and gives up after MAX_UNITS packets,
 * frames or elements.
 */

/** Compressed bytes above this are music, not a voice note. */
export const MAX_VOICE_BYTES = 8 * 1024 * 1024;
export const MAX_DECODE_SECONDS = 10 * 60;
/** Float PCM one decode may come to, at 48 kHz or the file's own rate. */
export const MAX_DECODE_PCM_BYTES = 120 * 1000 * 1000;

/** 10 minutes of the shortest Opus frame (2.5 ms) is 240,000. */
const MAX_UNITS = 500_000;

export interface VoiceBounds {
  container: 'ogg' | 'webm' | 'mp4' | 'mp3' | 'adts' | 'wav';
  /** Length of the audio, for the clock. */
  seconds: number;
  channels: number;
  sampleRate: number;
  /**
   * `seconds` is also a ceiling on what a decoder can produce. False for
   * AAC, where one sample or ADTS frame may carry many raw data blocks of
   * a few bytes each, and for WAV, where the demuxer probes 16-bit "PCM"
   * for an MP3 or AAC stream and decodes that instead. Those are never
   * decoded: the clock is right and the waveform is the stand-in.
   */
  bounded: boolean;
}

/** Counted length of a voice note, or null when it can't be known. */
export function voiceBounds(bytes: Uint8Array): VoiceBounds | null {
  const b = bytes;
  if (b.length < 16) return null;
  let found: VoiceBounds | null;
  if (ascii(b, 0, 'OggS')) found = oggOpus(b);
  else if (u32(b, 0) === 0x1a45dfa3) found = webmOpus(b);
  else if (ascii(b, 0, 'RIFF')) found = wav(b);
  else if (ascii(b, 4, 'ftyp')) found = mp4(b);
  else found = mpegAudio(b);
  return found && Number.isFinite(found.seconds) && found.seconds > 0
    ? found
    : null;
}

/** May this note be handed to `decodeAudioData`? */
export function mayDecode(
  bounds: VoiceBounds | null,
  byteLength: number
): bounds is VoiceBounds {
  if (!bounds || !bounds.bounded || byteLength > MAX_VOICE_BYTES) return false;
  if (bounds.channels < 1 || bounds.channels > 2) return false;
  const rate = Math.max(48_000, bounds.sampleRate);
  return (
    bounds.seconds <= MAX_DECODE_SECONDS &&
    bounds.seconds * rate * bounds.channels * 4 <= MAX_DECODE_PCM_BYTES
  );
}

// ---------------------------------------------------------------- bytes

function ascii(b: Uint8Array, at: number, text: string): boolean {
  if (at < 0 || at + text.length > b.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (b[at + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

const u16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const u32 = (b: Uint8Array, at: number) =>
  b[at] * 0x1000000 + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);
const u16le = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32le = (b: Uint8Array, at: number) =>
  (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)) + b[at + 3] * 0x1000000;

// ----------------------------------------------------------------- Opus

const SILK = [480, 960, 1920, 2880];
const CELT = [120, 240, 480, 960];
/** RFC 6716: a packet holds at most 120 ms. */
const MAX_PACKET = 5760;

/**
 * 48 kHz samples in one Opus packet, from its TOC byte (RFC 6716 §3.1)
 * and, for code 3, the frame count (§3.2.5). 0 when it isn't a packet.
 */
export function opusPacketSamples(
  toc: number,
  second: number,
  length: number
): number {
  if (length < 1) return 0;
  const config = toc >> 3;
  const frame =
    config < 12
      ? SILK[config & 3]
      : config < 16
        ? SILK[config & 1]
        : CELT[config & 3];
  const code = toc & 3;
  let frames = code === 0 ? 1 : 2;
  if (code === 3) {
    if (length < 2) return 0;
    frames = second & 0x3f;
  }
  const samples = frame * frames;
  return samples <= MAX_PACKET ? samples : 0;
}

/** Channels and pre-skip of an `OpusHead`; null unless mono or stereo. */
function opusHead(b: Uint8Array, at: number, length: number) {
  if (length < 19 || !ascii(b, at, 'OpusHead')) return null;
  if ((b[at + 8] & 0xf0) !== 0) return null;
  const channels = b[at + 9];
  // Mapping family 0; the others put many coded streams in one packet.
  if (channels < 1 || channels > 2 || b[at + 18] !== 0) return null;
  return { channels, preSkip: u16le(b, at + 10) };
}

function opusBounds(
  container: 'ogg' | 'webm',
  samples: number,
  preSkip: number,
  channels: number
): VoiceBounds | null {
  // Pre-skip is the sender's claim: it may trim encoder delay (a fraction
  // of a second) off the clock, never hide audio from the limits.
  if (preSkip > 48_000) return null;
  return {
    container,
    seconds: Math.max(samples - preSkip, 1) / 48_000,
    channels,
    sampleRate: 48_000,
    bounded: true,
  };
}

// ------------------------------------------------------------------ Ogg

let crcTable: Uint32Array | null = null;

function oggCrc(b: Uint8Array, start: number, end: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let j = 0; j < 8; j++)
        r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      crcTable[i] = r >>> 0;
    }
  }
  const table = crcTable;
  let crc = 0;
  for (let i = start; i < end; i++) {
    // The checksum field itself counts as zero.
    const at = i - start;
    const v = at >= 22 && at < 26 ? 0 : b[i];
    crc = ((crc << 8) ^ table[((crc >>> 24) ^ v) & 0xff]) >>> 0;
  }
  return crc;
}

interface OggStream {
  /** Packets finished so far: 0 = OpusHead next, 1 = OpusTags next. */
  packets: number;
  ended: boolean;
  /** Bytes of the packet under way; its first bytes are kept. */
  partial: number;
  first: number;
  second: number;
  tags: boolean;
}

/**
 * Every Opus packet of every logical stream, chained ones included.
 * Pages must follow one another with valid checksums: a demuxer drops a
 * page whose checksum is wrong and searches inside it for another one.
 */
function oggOpus(b: Uint8Array): VoiceBounds | null {
  const streams = new Map<number, OggStream>();
  let samples = 0;
  let preSkip = 0;
  let channels = 0;
  let units = 0;
  let at = 0;

  while (at < b.length) {
    if (at + 27 > b.length || !ascii(b, at, 'OggS') || b[at + 4] !== 0)
      return null;
    const flags = b[at + 5];
    const serial = u32le(b, at + 14);
    const segments = b[at + 26];
    const table = at + 27;
    let body = table + segments;
    if (body > b.length) return null;
    let end = body;
    for (let i = 0; i < segments; i++) end += b[table + i];
    if (end > b.length || oggCrc(b, at, end) !== u32le(b, at + 22)) return null;
    if (++units > MAX_UNITS) return null;

    let s = streams.get(serial);
    if (flags & 2) {
      if (s && !s.ended) return null;
      // The first page of a stream carries its OpusHead and nothing else.
      const head = opusHead(b, body, end - body);
      if (!head || segments !== 1 || flags & 1) return null;
      channels = Math.max(channels, head.channels);
      preSkip += head.preSkip;
      s = {
        packets: 0,
        ended: false,
        partial: 0,
        first: 0,
        second: 0,
        tags: false,
      };
      streams.set(serial, s);
    } else if (!s || s.ended) {
      return null;
    } else if (s.partial > 0 !== !!(flags & 1) && segments > 0) {
      return null;
    }

    for (let i = 0; i < segments; i++) {
      const length = b[table + i];
      if (s.partial === 0) {
        if (length > 0) s.first = b[body];
        s.second = length > 1 ? b[body + 1] : 0;
        if (s.packets === 1) s.tags = ascii(b, body, 'OpusTags');
      }
      s.partial += length;
      body += length;
      if (length === 255) continue;
      if (s.packets === 1) {
        if (!s.tags) return null;
      } else if (s.packets > 1) {
        const n = opusPacketSamples(s.first, s.second, s.partial);
        if (n === 0) return null;
        samples += n;
      }
      s.packets++;
      s.partial = 0;
      if (++units > MAX_UNITS) return null;
    }
    if (flags & 4) {
      if (s.partial > 0) return null;
      s.ended = true;
    }
    at = end;
  }
  for (const s of streams.values()) if (s.partial > 0) return null;
  return samples > 0 ? opusBounds('ogg', samples, preSkip, channels) : null;
}

// ----------------------------------------------------------------- WebM

const EBML = {
  segment: 0x18538067,
  cluster: 0x1f43b675,
  tracks: 0x1654ae6b,
  simpleBlock: 0xa3,
  blockGroup: 0xa0,
  block: 0xa1,
  trackEntry: 0xae,
  trackType: 0x83,
  trackNumber: 0xd7,
  codecId: 0x86,
  codecPrivate: 0x63a2,
  encodings: 0x6d80,
  audio: 0xe1,
  audioChannels: 0x9f,
} as const;

/** SeekHead, Void, CRC-32, Info, Tags, Cues, Chapters, Attachments. */
const SEGMENT_SKIP = new Set([
  0x114d9b74, 0xec, 0xbf, 0x1549a966, 0x1254c367, 0x1c53bb6b, 0x1043a770,
  0x1941a469,
]);
/** Timecode, Position, PrevSize, Void, CRC-32. */
const CLUSTER_SKIP = new Set([0xe7, 0xa7, 0xab, 0xec, 0xbf]);

interface Element {
  id: number;
  /** Where the content starts. */
  start: number;
  /** Where it ends; -1 for an unknown size. */
  end: number;
}

/** The element at `at`, inside a parent ending at `limit`. */
function element(b: Uint8Array, at: number, limit: number): Element | null {
  if (at >= limit) return null;
  let width = 1;
  for (let m = 0x80; m && !(b[at] & m); m >>= 1) width++;
  if (width > 4 || at + width >= limit) return null;
  let id = 0;
  for (let i = 0; i < width; i++) id = id * 256 + b[at + i];
  const size = vint(b, at + width, limit);
  if (!size) return null;
  const start = at + width + size.width;
  if (size.value < 0) return { id, start, end: -1 };
  const end = start + size.value;
  return end <= limit ? { id, start, end } : null;
}

/** A variable-length integer; value -1 when every bit is set (unknown). */
function vint(b: Uint8Array, at: number, limit: number) {
  if (at >= limit || b[at] === 0) return null;
  let width = 1;
  for (let m = 0x80; !(b[at] & m); m >>= 1) width++;
  if (at + width > limit) return null;
  let value = b[at] & (0xff >> width);
  let ones = value === 0xff >> width;
  for (let i = 1; i < width; i++) {
    value = value * 256 + b[at + i];
    if (b[at + i] !== 0xff) ones = false;
  }
  if (ones) return { value: -1, width };
  return value <= Number.MAX_SAFE_INTEGER ? { value, width } : null;
}

function uint(b: Uint8Array, e: Element): number {
  let v = 0;
  for (let i = e.start; i < e.end; i++) v = v * 256 + b[i];
  return v;
}

/**
 * One Opus track's blocks, laced ones included. An element id that does
 * not belong where it stands is malformed, and so is a content encoding
 * (compression or header stripping would change the TOC bytes).
 */
function webmOpus(b: Uint8Array): VoiceBounds | null {
  const head = element(b, 0, b.length);
  if (!head || head.end < 0) return null;
  const segment = element(b, head.end, b.length);
  if (!segment || segment.id !== EBML.segment) return null;
  if (segment.end >= 0 && segment.end !== b.length) return null;

  let track: { number: number; channels: number; preSkip: number } | null =
    null;
  let samples = 0;
  let units = 0;
  let at = segment.start;
  /** Where the open cluster ends; b.length when its size is unknown. */
  let cluster = -1;

  while (at < b.length) {
    if (++units > MAX_UNITS) return null;
    if (cluster === at) cluster = -1;
    const limit: number = cluster >= 0 ? cluster : b.length;
    const e = element(b, at, limit);
    if (!e) return null;

    if (e.id === EBML.cluster || e.id === EBML.tracks) {
      // Ends an unknown-size cluster; inside a sized one it can't appear.
      if (cluster >= 0 && cluster !== b.length) return null;
      cluster = -1;
      if (e.id === EBML.tracks) {
        if (track || e.end < 0) return null;
        track = webmTrack(b, e);
        if (!track) return null;
        at = e.end;
      } else {
        if (!track) return null;
        cluster = e.end < 0 ? b.length : e.end;
        at = e.start;
      }
      continue;
    }
    if (e.end < 0) return null;

    if (cluster >= 0 && track) {
      if (e.id === EBML.simpleBlock) {
        const n = blockSamples(b, e, track.number);
        if (!n) return null;
        samples += n.samples;
        units += n.frames;
      } else if (e.id === EBML.blockGroup) {
        let inner = e.start;
        while (inner < e.end) {
          const child = element(b, inner, e.end);
          if (!child || child.end < 0 || ++units > MAX_UNITS) return null;
          if (child.id === EBML.block) {
            const n = blockSamples(b, child, track.number);
            if (!n) return null;
            samples += n.samples;
            units += n.frames;
          }
          inner = child.end;
        }
      } else if (!CLUSTER_SKIP.has(e.id)) {
        // Cues or Tags after an unknown-size cluster end it.
        if (cluster !== b.length || !SEGMENT_SKIP.has(e.id)) return null;
        cluster = -1;
      }
    } else if (!SEGMENT_SKIP.has(e.id)) {
      return null;
    }
    at = e.end;
  }
  return track && samples > 0
    ? opusBounds('webm', samples, track.preSkip, track.channels)
    : null;
}

/** The only TrackEntry of `Tracks`; null unless it is plain Opus audio. */
function webmTrack(b: Uint8Array, tracks: Element) {
  let entry: Element | null = null;
  for (let at = tracks.start; at < tracks.end;) {
    const e = element(b, at, tracks.end);
    if (!e || e.end < 0) return null;
    if (e.id === EBML.trackEntry) {
      if (entry) return null;
      entry = e;
    }
    at = e.end;
  }
  if (!entry) return null;

  let number = -1;
  let channels = 1;
  let preSkip = 0;
  let opus = false;
  for (let at = entry.start; at < entry.end;) {
    const e = element(b, at, entry.end);
    if (!e || e.end < 0) return null;
    if (e.id === EBML.encodings) return null;
    if (e.id === EBML.trackType && uint(b, e) !== 2) return null;
    if (e.id === EBML.trackNumber) number = uint(b, e);
    if (e.id === EBML.codecId) {
      if (e.end - e.start !== 6 || !ascii(b, e.start, 'A_OPUS')) return null;
      opus = true;
    }
    if (e.id === EBML.codecPrivate) {
      const h = opusHead(b, e.start, e.end - e.start);
      if (!h) return null;
      channels = Math.max(channels, h.channels);
      preSkip = h.preSkip;
    }
    if (e.id === EBML.audio) {
      for (let inner = e.start; inner < e.end;) {
        const a = element(b, inner, e.end);
        if (!a || a.end < 0) return null;
        if (a.id === EBML.audioChannels)
          channels = Math.max(channels, uint(b, a));
        inner = a.end;
      }
    }
    at = e.end;
  }
  return opus && number > 0 && channels <= 2
    ? { number, channels, preSkip }
    : null;
}

/** Samples and frames of one (Simple)Block. */
function blockSamples(b: Uint8Array, e: Element, track: number) {
  const n = vint(b, e.start, e.end);
  if (!n || n.value !== track) return null;
  let at = e.start + n.width + 2;
  if (at >= e.end) return null;
  const lacing = (b[at++] >> 1) & 3;

  const sizes: number[] = [];
  if (lacing === 0) {
    sizes.push(e.end - at);
  } else {
    if (at >= e.end) return null;
    const count = b[at++] + 1;
    if (lacing === 2) {
      const each = (e.end - at) / count;
      for (let i = 0; i < count; i++) sizes.push(each);
    } else {
      let total = 0;
      for (let i = 0; i < count - 1; i++) {
        let size = 0;
        if (lacing === 1) {
          let v: number;
          do {
            if (at >= e.end) return null;
            v = b[at++];
            size += v;
          } while (v === 255);
        } else {
          const v = vint(b, at, e.end);
          if (!v || v.value < 0) return null;
          at += v.width;
          // After the first, a signed difference from the previous size.
          size =
            i === 0
              ? v.value
              : sizes[i - 1] + v.value - (2 ** (7 * v.width - 1) - 1);
        }
        if (size < 0) return null;
        total += size;
        sizes.push(size);
      }
      sizes.push(e.end - at - total);
    }
  }

  let samples = 0;
  for (const size of sizes) {
    if (!Number.isInteger(size) || size < 1 || at + size > e.end) return null;
    const s = opusPacketSamples(b[at], size > 1 ? b[at + 1] : 0, size);
    if (s === 0) return null;
    samples += s;
    at += size;
  }
  return { samples, frames: sizes.length };
}

// ------------------------------------------------------------------ WAV

/** PCM (1) or float (3): the bytes of the one data chunk. */
function wav(b: Uint8Array): VoiceBounds | null {
  if (!ascii(b, 8, 'WAVE')) return null;
  let fmt: { channels: number; sampleRate: number; bytes: number } | null =
    null;
  let data = -1;
  let at = 12;
  while (at + 8 <= b.length) {
    const size = u32le(b, at + 4);
    const start = at + 8;
    if (start + size > b.length) return null;
    if (ascii(b, at, 'fmt ')) {
      if (fmt || size < 16) return null;
      const tag = u16le(b, start);
      if (tag !== 1 && tag !== 3) return null;
      fmt = {
        channels: u16le(b, start + 2),
        sampleRate: u32le(b, start + 4),
        bytes: u16le(b, start + 14) / 8,
      };
    } else if (ascii(b, at, 'data')) {
      if (data >= 0) return null;
      data = size;
    }
    at = start + size + (size & 1);
  }
  if (!fmt || data < 0) return null;
  const { channels, sampleRate, bytes } = fmt;
  if (channels < 1 || channels > 2 || ![1, 2, 3, 4, 8].includes(bytes))
    return null;
  if (sampleRate < 3_000 || sampleRate > 768_000) return null;
  return {
    container: 'wav',
    seconds: data / (bytes * channels * sampleRate),
    channels,
    sampleRate,
    bounded: false,
  };
}

// ------------------------------------------------------------- MP3, ADTS

const MP3_RATES = [44_100, 48_000, 32_000];
const MP3_KBPS_V1 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const MP3_KBPS_V2 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];
const AAC_RATES = [
  96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000,
  12_000, 11_025, 8_000, 7_350,
];

interface Frame {
  kind: 'mp3' | 'adts';
  length: number;
  samples: number;
  channels: number;
  sampleRate: number;
}

/** The MPEG Layer III or ADTS frame header at `at`. */
function mpegFrame(b: Uint8Array, at: number): Frame | null {
  if (at + 7 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0)
    return null;
  const layer = (b[at + 1] >> 1) & 3;

  if (layer === 0) {
    if ((b[at + 1] & 0xf0) !== 0xf0) return null;
    const sampleRate = AAC_RATES[(b[at + 2] >> 2) & 0xf];
    const config = ((b[at + 2] & 1) << 2) | (b[at + 3] >> 6);
    const length =
      ((b[at + 3] & 3) << 11) | (b[at + 4] << 3) | (b[at + 5] >> 5);
    if (!sampleRate || length < 8) return null;
    return {
      kind: 'adts',
      length,
      samples: 1024 * ((b[at + 6] & 3) + 1),
      channels: config,
      sampleRate,
    };
  }

  const version = (b[at + 1] >> 3) & 3; // 0: 2.5, 2: 2, 3: 1
  const rateIndex = (b[at + 2] >> 2) & 3;
  if (layer !== 1 || version === 1 || rateIndex === 3) return null;
  const kbps = (version === 3 ? MP3_KBPS_V1 : MP3_KBPS_V2)[b[at + 2] >> 4];
  if (!kbps) return null; // free format or invalid
  const sampleRate =
    MP3_RATES[rateIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const samples = version === 3 ? 1152 : 576;
  return {
    kind: 'mp3',
    length:
      Math.floor((samples * 125 * kbps) / sampleRate) + ((b[at + 2] >> 1) & 1),
    samples,
    channels: b[at + 3] >> 6 === 3 ? 1 : 2,
    sampleRate,
  };
}

/**
 * A raw MP3 or ADTS stream: frame after frame, all of one kind, after an
 * optional ID3v2 tag and before an optional ID3v1.
 */
function mpegAudio(b: Uint8Array): VoiceBounds | null {
  let at = 0;
  if (ascii(b, 0, 'ID3')) {
    if ((b[6] | b[7] | b[8] | b[9]) & 0x80) return null;
    const size = (b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9];
    at = 10 + size + (b[5] & 0x10 ? 10 : 0);
  }
  const begin = at;
  const first = mpegFrame(b, at);
  if (!first) return null;
  let end = b.length;
  if (end - 128 > at && ascii(b, end - 128, 'TAG')) end -= 128;

  let samples = 0;
  let frames = 0;
  while (at < end) {
    const f = mpegFrame(b, at);
    if (
      !f ||
      f.kind !== first.kind ||
      f.sampleRate !== first.sampleRate ||
      f.channels !== first.channels ||
      at + f.length > end ||
      ++frames > MAX_UNITS
    )
      return null;
    samples += f.samples;
    at += f.length;
  }
  // Fewer frames than a demuxer needs to call it MP3 leaves the choice
  // of format to the payload.
  if (frames < 8) return null;
  return {
    container: first.kind,
    seconds: samples / first.sampleRate,
    channels: first.channels,
    sampleRate: first.sampleRate,
    bounded: first.kind === 'mp3' && onlyMp3(b, begin, end),
  };
}

/**
 * No demuxer can take this MP3 stream for MP4 (an atom name in bytes 4-7)
 * or for ADTS (two chained ADTS headers anywhere inside it).
 */
function onlyMp3(b: Uint8Array, start: number, end: number): boolean {
  let letters = 0;
  for (let i = start + 4; i < start + 8; i++) {
    const c = b[i] | 0x20;
    if ((c >= 0x61 && c <= 0x7a) || b[i] === 0x20) letters++;
  }
  if (letters === 4) return false;
  for (let i = start; i < end - 7; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xf6) !== 0xf0) continue;
    const f = mpegFrame(b, i);
    if (f && mpegFrame(b, i + f.length)?.kind === 'adts') return false;
  }
  return true;
}

// ------------------------------------------------------------------ MP4

/**
 * The one audio track of a plain MP4/M4A, for the clock only (AAC is
 * never `bounded`). The larger of what the time-to-sample table says and
 * what the number of AAC samples comes to. Fragmented files are unknown.
 */
function mp4(b: Uint8Array): VoiceBounds | null {
  /** Boxes to look inside; everything else is stepped over. */
  const open = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
  let timescale = 0;
  let duration = -1; // of stts, in timescale units
  let samples = -1; // of stsz
  let channels = 0;
  let sampleRate = 0;
  let sound = 0;
  let units = 0;

  // Boxes nest but a container's children are read in place, so one
  // forward walk visits them all: entering a box just moves past its header.
  let at = 0;
  while (at + 8 <= b.length) {
    if (++units > MAX_UNITS) return null;
    let size = u32(b, at);
    const type = String.fromCharCode(
      b[at + 4],
      b[at + 5],
      b[at + 6],
      b[at + 7]
    );
    let header = 8;
    if (size === 1) {
      if (at + 16 > b.length) return null;
      size = u32(b, at + 8) * 2 ** 32 + u32(b, at + 12);
      header = 16;
    } else if (size === 0) size = b.length - at;
    const end = at + size;
    if (size < header || end > b.length) return null;
    const body = at + header;

    if (open.has(type)) {
      at = body;
      continue;
    }
    if (type === 'moof' || type === 'mvex') return null;
    if (type === 'hdlr') {
      if (end - body < 12) return null;
      if (ascii(b, body + 8, 'soun')) sound++;
    } else if (type === 'mdhd') {
      const long = b[body] === 1 ? 20 : 12;
      if (end - body < long + 4) return null;
      timescale = u32(b, body + long);
    } else if (type === 'stts') {
      if (end - body < 8 || duration >= 0) return null;
      const count = u32(b, body + 4);
      if (count > MAX_UNITS || body + 8 + count * 8 > end) return null;
      duration = 0;
      for (let i = 0; i < count; i++)
        duration += u32(b, body + 8 + i * 8) * u32(b, body + 12 + i * 8);
    } else if (type === 'stsz') {
      if (end - body < 12 || samples >= 0) return null;
      samples = u32(b, body + 8);
    } else if (type === 'stsd') {
      const entry = body + 8;
      if (end - entry < 36 || !ascii(b, entry + 4, 'mp4a')) return null;
      channels = u16(b, entry + 24);
      sampleRate = u16(b, entry + 32);
    }
    at = end;
  }
  if (sound !== 1 || timescale < 1 || duration < 0 || samples < 1) return null;
  if (sampleRate < 3_000 || channels < 1) return null;
  // Above 24 kHz a sample is 1024 frames; at or below it, `sampleRate` may
  // be HE-AAC's core rate, where 1024 core frames last just as long. A
  // table that says 2048 per sample at the output rate gives the same.
  return {
    container: 'mp4',
    seconds: Math.max(duration / timescale, (samples * 1024) / sampleRate),
    channels,
    sampleRate,
    bounded: false,
  };
}
