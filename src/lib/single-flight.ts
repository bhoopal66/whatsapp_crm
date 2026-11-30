/**
 * One run at a time in this process: while a call of the returned function
 * is still running, a further call resolves to `busy` at once instead of
 * starting a second run. A run that throws frees the slot like one that
 * returns.
 *
 * For background jobs started from the automations cron, whose interval can
 * be shorter than a slow run (the note taker's outside calls can take
 * minutes): overlapping runs would repeat the same outside requests.
 */
export function singleFlight<T, B>(
  run: () => Promise<T>,
  busy: B
): () => Promise<T | B> {
  let running = false;
  return async () => {
    if (running) return busy;
    running = true;
    try {
      return await run();
    } finally {
      running = false;
    }
  };
}
