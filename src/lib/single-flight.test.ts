import { describe, expect, it, vi } from 'vitest';

import { singleFlight } from './single-flight';

/** A run that stays in flight until `finish` is called. */
function pending<T>() {
  let finish!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

describe('singleFlight', () => {
  it('answers busy while a run is still going, and runs again after it', async () => {
    const first = pending<string>();
    const run = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce('second');
    const once = singleFlight(run, 'busy');

    const a = once();
    await expect(once()).resolves.toBe('busy');
    expect(run).toHaveBeenCalledTimes(1);

    first.finish('first');
    await expect(a).resolves.toBe('first');
    await expect(once()).resolves.toBe('second');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('frees the slot when a run throws', async () => {
    const first = pending<string>();
    const run = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce('again');
    const once = singleFlight(run, null);

    const a = once();
    first.fail(new Error('vexa down'));
    await expect(a).rejects.toThrow('vexa down');
    await expect(once()).resolves.toBe('again');
  });

  it('stops waiting on a run that is stuck past staleAfterMs', async () => {
    let t = 0;
    const stuck = pending<string>();
    const run = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(stuck.promise)
      .mockResolvedValue('fresh');
    const once = singleFlight(run, 'busy', {
      staleAfterMs: 1000,
      now: () => t,
    });

    void once();
    t = 999;
    await expect(once()).resolves.toBe('busy');
    t = 1000;
    const second = pending<string>();
    run.mockReturnValueOnce(second.promise);
    const b = once();
    expect(run).toHaveBeenCalledTimes(2);

    // The stuck run settling late does not free the newer run's slot.
    stuck.finish('late');
    await Promise.resolve();
    t = 1500;
    await expect(once()).resolves.toBe('busy');
    second.finish('second');
    await expect(b).resolves.toBe('second');
  });
});
