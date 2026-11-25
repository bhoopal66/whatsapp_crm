/**
 * The player's waveform decode, kept to a bounded cost: only a note whose
 * counted length `mayDecode` admits, one at a time across the page, and
 * given up after DECODE_TIMEOUT_MS. See voice-bounds.ts for why.
 */

import {
  MAX_VOICE_BYTES,
  mayDecode,
  voiceBounds,
  type VoiceBounds,
} from './voice-bounds';
import { peaksFromSamples } from './voice-waveform';

export const DECODE_TIMEOUT_MS = 10_000;

/**
 * `decodeAudioData` resamples to the context's rate. Forty bars need no
 * more than this, and the resampled copy is a sixth of the 48 kHz one.
 * It does not shrink the decode itself, which runs at the file's rate.
 */
const DECODE_RATE = 8_000;

const MAX_CACHED = 60;

export interface Decoded {
  peaks: number[];
  duration: number;
}

/** By URL, so reopening a chat doesn't read or decode a note again. */
const boundsCache = new Map<string, VoiceBounds | null>();
const decodedCache = new Map<string, Decoded | null>();

function remember<T>(cache: Map<string, T>, url: string, value: T) {
  cache.set(url, value);
  while (cache.size > MAX_CACHED) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** What the note's own frames say it holds; null when that is unknown. */
export async function measureVoice(
  url: string,
  blob: Blob
): Promise<VoiceBounds | null> {
  const cached = boundsCache.get(url);
  if (cached !== undefined) return cached;
  const bounds =
    blob.size <= MAX_VOICE_BYTES
      ? voiceBounds(new Uint8Array(await blob.arrayBuffer()))
      : null;
  remember(boundsCache, url, bounds);
  return bounds;
}

/** The decode under way and the ones waiting behind it. */
let turn: Promise<unknown> = Promise.resolve();

/**
 * The waveform of a note, or null. Waits its turn; `signal` aborted by
 * then (scrolled away, unmounted) skips it, and it may be asked for again.
 */
export function decodeVoice(
  url: string,
  blob: Blob,
  signal: AbortSignal
): Promise<Decoded | null> {
  const run = async () => {
    if (signal.aborted) return null;
    const cached = decodedCache.get(url);
    if (cached !== undefined) return cached;
    const result = await decodeNow(url, blob);
    remember(decodedCache, url, result);
    return result;
  };
  const mine = turn.then(run);
  turn = mine;
  return mine;
}

/** Never rejects, and always settles within DECODE_TIMEOUT_MS. */
async function decodeNow(url: string, blob: Blob): Promise<Decoded | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DECODE_TIMEOUT_MS);
  });
  const work = async (): Promise<Decoded | null> => {
    const bounds = await measureVoice(url, blob);
    if (!mayDecode(bounds, blob.size)) return null;
    if (typeof OfflineAudioContext === 'undefined') return null;
    // An offline context needs no user gesture and owns no device.
    const ctx = new OfflineAudioContext(1, 1, DECODE_RATE);
    const buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
    return {
      peaks: peaksFromSamples(buffer.getChannelData(0)),
      duration: buffer.duration,
    };
  };
  try {
    return await Promise.race([work().catch(() => null), gaveUp]);
  } finally {
    clearTimeout(timer);
  }
}
