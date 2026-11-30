/**
 * One run at a time in this process: while a call of the returned function
 * is still running, a further call resolves to `busy` at once instead of
 * starting a second run. A run that throws frees the slot like one that
 * returns.
 *
 * For background jobs started from the automations cron, whose interval can
 * be shorter than a slow run (the note taker's outside calls can take
 * minutes): overlapping runs would repeat the same outside requests.
 *
 * `staleAfterMs`: a run still going after this long no longer blocks (a
 * hung call must not stop the job until the process restarts); the stuck
 * run is left to settle on its own and cannot free the newer run's slot.
 */
export function singleFlight<T, B>(
  run: () => Promise<T>,
  busy: B,
  opts: { staleAfterMs?: number; now?: () => number } = {}
): () => Promise<T | B> {
  const now = opts.now ?? Date.now;
  let current: { startedAt: number } | null = null;
  return async () => {
    if (
      current &&
      !(
        opts.staleAfterMs !== undefined &&
        now() - current.startedAt >= opts.staleAfterMs
      )
    ) {
      return busy;
    }
    const mine = { startedAt: now() };
    current = mine;
    try {
      return await run();
    } finally {
      if (current === mine) current = null;
    }
  };
}
