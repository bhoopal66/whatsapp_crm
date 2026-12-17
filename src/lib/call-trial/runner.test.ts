import { describe, expect, it } from 'vitest';

import { runTrial, WORKERS } from './runner';
import type { StepOutcome, TrialRow } from './types';

const row = (callId: string) => ({ callId }) as TrialRow;
const speech = (id: string): StepOutcome => ({ did: 'speech', row: row(id) });

/** Answers the list in order, then repeats its last entry. */
function world(
  answers: (StepOutcome | 'busy' | 'error')[],
  pauseAfter = Infinity
) {
  const waits: number[] = [];
  const rows: string[] = [];
  let steps = 0;
  return {
    waits,
    rows,
    steps: () => steps,
    run: () =>
      runTrial({
        step: async () => {
          const got = answers[Math.min(steps, answers.length - 1)];
          steps += 1;
          return got;
        },
        onRow: (r) => rows.push(r.callId),
        paused: () => steps >= pauseAfter,
        wait: async (ms) => {
          waits.push(ms);
        },
      }),
  };
}

describe('runTrial', () => {
  it('hands on each row until nothing is left', async () => {
    const w = world([
      speech('a'),
      speech('b'),
      { did: 'analysis', row: row('a') },
      { did: 'speech', row: null },
      { did: 'nothing', left: 0 },
    ]);
    await expect(w.run()).resolves.toBe('finished');
    expect(w.rows).toEqual(['a', 'b', 'a']);
  });

  it('waits while others are at work, instead of ending', async () => {
    const w = world([
      { did: 'nothing', left: 2 },
      speech('a'),
      { did: 'nothing', left: 0 },
    ]);
    await expect(w.run()).resolves.toBe('finished');
    expect(w.waits).toEqual([4000]);
  });

  it("stops every worker on the account's trouble", async () => {
    const w = world([{ did: 'stopped', reason: 'no_credit' }]);
    await expect(w.run()).resolves.toBe('no_credit');
    expect(w.steps()).toBeLessThanOrEqual(WORKERS);
  });

  it('pauses before the next step and keeps what was under way', async () => {
    const w = world([speech('a')], WORKERS);
    await expect(w.run()).resolves.toBe('paused');
    expect(w.rows).toHaveLength(WORKERS);
  });

  it('waits when asked too often and does not count it as an error', async () => {
    const w = world([
      'busy',
      'busy',
      'busy',
      'busy',
      'busy',
      'busy',
      { did: 'nothing', left: 0 },
    ]);
    await expect(w.run()).resolves.toBe('finished');
    expect(w.waits).toEqual(Array(6).fill(10_000));
  });

  it('gives up after errors with no good answer between them', async () => {
    const w = world(['error']);
    await expect(w.run()).resolves.toBe('failed');
    expect(w.steps()).toBeLessThanOrEqual(4 + WORKERS);
    const ok = world([
      'error',
      'error',
      speech('a'),
      'error',
      'error',
      speech('b'),
      { did: 'nothing', left: 0 },
    ]);
    await expect(ok.run()).resolves.toBe('finished');
  });
});
