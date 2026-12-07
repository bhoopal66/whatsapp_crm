import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_LINE_BYTES, boundedLines } from './bounded-lines';

const enc = new TextEncoder();

function source(chunks: string[], hang = false) {
  const cancel = vi.fn();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]));
      else if (!hang) c.close();
      else return new Promise(() => undefined);
    },
    cancel,
  });
  return { body, cancel };
}

async function drain(s: ReadableStream<Uint8Array>) {
  const r = s.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await r.read();
    if (done) return out;
    out += dec.decode(value, { stream: true });
  }
}

afterEach(() => vi.useRealTimers());

describe('boundedLines', () => {
  it('passes lines through unchanged', async () => {
    const { body } = source(['{"a":1}\n{"b"', ':2}\n{"c":3}\n']);
    expect(await drain(boundedLines(body, 60_000))).toBe(
      '{"a":1}\n{"b":2}\n{"c":3}\n'
    );
  });

  it('goes on reading when a chunk holds no whole line', async () => {
    // A long line split over several chunks: a pull that passes nothing
    // on is not called again, so it must read until a line is whole.
    const { body } = source(['{"a"', ':1', '}\n{"b":2}\n']);
    const stalled = new Promise<string>((resolve) =>
      setTimeout(() => resolve('stalled'), 500)
    );
    expect(
      await Promise.race([drain(boundedLines(body, 60_000)), stalled])
    ).toBe('{"a":1}\n{"b":2}\n');
  });

  it('stops holding a line that never ends', async () => {
    const { body, cancel } = source(
      ['{"a":1}\n', 'x'.repeat(MAX_LINE_BYTES + 1)],
      true
    );
    expect(await drain(boundedLines(body, 60_000))).toBe('{"a":1}\n');
    expect(cancel).toHaveBeenCalled();
  });

  it('ends when the source ends early', async () => {
    const { body } = source(['{"a":1}\n']);
    expect(await drain(boundedLines(body, 60_000))).toBe('{"a":1}\n');
  });

  it('closes cleanly at the limit after the last whole line and cancels', async () => {
    vi.useFakeTimers();
    const { body, cancel } = source(['{"a":1}\n{"b"'], true);
    const out = drain(boundedLines(body, 1000));
    await vi.advanceTimersByTimeAsync(1001);
    expect(await out).toBe('{"a":1}\n');
    expect(cancel).toHaveBeenCalled();
  });
});
