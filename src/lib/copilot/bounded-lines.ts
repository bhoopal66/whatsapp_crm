/** The longest one response follows the agent; the browser then resumes. */
export const COPILOT_STREAM_MAX_MS = 15 * 60_000;

/** The longest partial line held while its newline is awaited. */
export const MAX_LINE_BYTES = 1024 * 1024;

/**
 * Bounds how long the app passes the agent's NDJSON stream through.
 *
 * Bytes go on as they arrive, but only up to the last newline seen: a
 * partial line is held until its newline comes. At `maxMs` the source is
 * cancelled, the held partial line is dropped and the output closes
 * normally, so the browser (which reconnects with `from` = the next line
 * it has not folded, copilot-chat.tsx) never sees half a line or an
 * errored stream. A source that ends first ends the output, its last
 * unterminated line passed on as it came (the browser flushes it). A
 * line that outgrows `MAX_LINE_BYTES` ends the output the same clean way.
 */
export function boundedLines(
  body: ReadableStream<Uint8Array>,
  maxMs: number,
  now: () => number = Date.now
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const deadline = now() + maxMs;
  let held = new Uint8Array(0);
  const NEWLINE = 10;

  const join = (a: Uint8Array, b: Uint8Array) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Until a whole line can go on, or the stream ends: a pull that
      // passes nothing on is not called again (the reader would wait for
      // ever on a line split over several chunks).
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const limit = new Promise<'limit'>((resolve) => {
            timer = setTimeout(
              () => resolve('limit'),
              Math.max(0, deadline - now())
            );
          });
          const next = await Promise.race([reader.read(), limit]);
          if (next === 'limit') {
            await reader.cancel().catch(() => undefined);
            controller.close();
            return;
          }
          if (next.done) {
            if (held.length > 0) controller.enqueue(held);
            held = new Uint8Array(0);
            controller.close();
            return;
          }
          const all = join(held, next.value);
          const cut = all.lastIndexOf(NEWLINE) + 1;
          held = all.slice(cut);
          if (cut > 0) controller.enqueue(all.slice(0, cut));
          if (held.length > MAX_LINE_BYTES) {
            // Not a line of the agent's stream: stop holding it.
            held = new Uint8Array(0);
            await reader.cancel().catch(() => undefined);
            controller.close();
            return;
          }
          if (cut > 0) return;
        } catch (err) {
          controller.error(err);
          return;
        } finally {
          clearTimeout(timer);
        }
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}
