// A dialog that starts a request and can be closed, or pointed at another
// person, before the answer comes back. `begin()` hands out a number;
// `invalidate()` (close, switch person) makes every earlier number stale,
// so a late answer is dropped by `isCurrent()`.

export interface RequestGuard {
  begin(): number;
  invalidate(): void;
  isCurrent(request: number): boolean;
}

export function createRequestGuard(): RequestGuard {
  let current = 0;
  return {
    begin: () => ++current,
    invalidate: () => {
      current++;
    },
    isCurrent: (request) => request === current,
  };
}

/**
 * Runs `fn` at most once until `reset()`. A promise that rejects (or a
 * throw) gives the turn back so the person can try again; a promise that
 * resolves keeps it spent: the dialog is closing.
 */
export function createOnceGuard() {
  let fired = false;
  return {
    run(fn: () => unknown): void {
      if (fired) return;
      fired = true;
      try {
        const out = fn();
        if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
          (out as PromiseLike<unknown>).then(undefined, () => {
            fired = false;
          });
        }
      } catch (err) {
        fired = false;
        throw err;
      }
    },
    reset(): void {
      fired = false;
    },
  };
}
