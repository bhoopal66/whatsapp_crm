import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as f from './voice-bounds.fixture';

type Finish = () => void;
let decodes: Finish[] = [];
let running = 0;
let most = 0;

class FakeContext {
  decodeAudioData() {
    running++;
    most = Math.max(most, running);
    return new Promise((resolve) => {
      decodes.push(() => {
        running--;
        resolve({ duration: 5, getChannelData: () => new Float32Array(400) });
      });
    });
  }
}

const note = () => new Blob([f.oggFile(f.repeat(250, f.speech)) as BlobPart]);
const live = () => new AbortController().signal;
const settle = () => vi.advanceTimersByTimeAsync(5);

async function load() {
  vi.resetModules();
  return import('./voice-decode');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('OfflineAudioContext', FakeContext);
  decodes = [];
  running = most = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Blob reads are real I/O turns; let them happen. */
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) {
    await new Promise((r) => setImmediate(r));
    await settle();
  }
  expect(check()).toBe(true);
}

describe('decodeVoice', () => {
  it('never hands a bomb to the decoder, and keeps its length', async () => {
    const { decodeVoice, measureVoice } = await load();
    const bomb = new Blob([
      f.oggFile(f.repeat(16_600, f.bombPacket)) as BlobPart,
    ]);
    // Unbounded, this would wait for a decode nobody finishes.
    const result = await Promise.race([
      decodeVoice('bomb', bomb, live()),
      (async () => {
        for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
        return 'decoding';
      })(),
    ]);
    expect(decodes).toHaveLength(0);
    expect(result).toBeNull();
    expect((await measureVoice('bomb', bomb))?.seconds).toBeCloseTo(1992, 0);
  });

  it('runs one at a time, skips an aborted turn and caches a result', async () => {
    const { decodeVoice } = await load();
    const gone = new AbortController();
    const a = decodeVoice('a', note(), live());
    const b = decodeVoice('b', note(), gone.signal);
    const c = decodeVoice('c', note(), live());
    await until(() => decodes.length === 1);
    gone.abort();
    decodes[0]();
    expect((await a)?.duration).toBe(5);
    expect(await b).toBeNull();
    await until(() => decodes.length === 2);
    decodes[1]();
    expect((await c)?.peaks).toHaveLength(40);
    expect(most).toBe(1);
    expect((await decodeVoice('a', note(), live()))?.duration).toBe(5);
    // Skipped, not refused: it decodes when asked again.
    const again = decodeVoice('b', note(), live());
    await until(() => decodes.length === 3);
    decodes[2]();
    expect((await again)?.duration).toBe(5);
  });

  it('gives up after 10 s, drops the result and goes on', async () => {
    const { decodeVoice, DECODE_TIMEOUT_MS } = await load();
    const slow = decodeVoice('slow', note(), live());
    const next = decodeVoice('next', note(), live());
    await until(() => decodes.length === 1);
    await vi.advanceTimersByTimeAsync(DECODE_TIMEOUT_MS);
    expect(await slow).toBeNull();
    await until(() => decodes.length === 2);
    decodes[1]();
    expect((await next)?.duration).toBe(5);
    decodes[0]();
    expect(await decodeVoice('slow', note(), live())).toBeNull();
    expect(decodes).toHaveLength(2);
  });
});
