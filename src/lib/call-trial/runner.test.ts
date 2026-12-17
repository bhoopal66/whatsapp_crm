import { describe, expect, it } from 'vitest';

import { pageRun, runTrial, WORKERS } from './runner';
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

describe('pageRun', () => {
  const done: StepOutcome = { did: 'nothing', left: 0 };

  function page(over: { onStep?: (n: number) => unknown } = {}) {
    const log: string[] = [];
    let steps = 0;
    const trial = pageRun({
      onRow: (r) => log.push(`row ${r.callId}`),
      reload: async () => {
        log.push('reload');
      },
      sleep: async (ms) => {
        log.push(`sleep ${ms}`);
      },
    });
    const step = async (): Promise<StepOutcome> => {
      steps += 1;
      log.push('step');
      over.onStep?.(steps);
      return steps === 1 ? speech('a') : done;
    };
    return { trial, step, log, steps: () => steps };
  }

  it('reads everything again before it says how the run ended', async () => {
    const p = page();
    await expect(p.trial.go(p.step)).resolves.toBe('finished');
    expect(p.log.at(-1)).toBe('reload');
    expect(p.log.filter((l) => l === 'reload')).toHaveLength(1);
  });

  it('asks for nothing once the page was left', async () => {
    const p = page();
    p.trial.shown(false);
    expect(p.trial.go(p.step)).toBeNull();
    expect(p.log).toEqual([]);
  });

  it('asks for no new step, and says nothing, when left during the run', async () => {
    const p = page({ onStep: (n) => n === 1 && p.trial.shown(false) });
    await expect(p.trial.go(p.step)).resolves.toBeNull();
    expect(p.steps()).toBeLessThanOrEqual(WORKERS);
    expect(p.log).not.toContain('reload');
    // The next visit of the same page goes on.
    p.trial.shown(true);
    await expect(p.trial.go(p.step)).resolves.toBe('finished');
  });

  it('never runs twice at once', async () => {
    const p = page();
    const first = p.trial.go(p.step);
    expect(p.trial.go(p.step)).toBeNull();
    await first;
    await expect(p.trial.go(p.step)).resolves.toBe('finished');
  });

  it('stays paused until the next start', async () => {
    const p = page({ onStep: () => p.trial.pause() });
    await expect(p.trial.go(p.step)).resolves.toBe('paused');
    expect(p.log.at(-1)).toBe('reload');
  });

  it('does not wait out a pause', async () => {
    let clock = 0;
    let slept = 0;
    const trial = pageRun({
      onRow: () => {},
      reload: async () => {},
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        slept += 1;
        if (slept === 3) trial.pause();
      },
    });
    await expect(
      trial.go(async () => ({ did: 'nothing', left: 2 }))
    ).resolves.toBe('paused');
    expect(slept).toBeLessThanOrEqual(3 + WORKERS);
  });

  it('waits by the clock: late timers do not add up', async () => {
    let clock = 0;
    let slept = 0;
    let steps = 0;
    const trial = pageRun({
      onRow: () => {},
      reload: async () => {},
      now: () => clock,
      // A tab in the background: every timer comes a minute late.
      sleep: async () => {
        clock += 60_000;
        slept += 1;
      },
    });
    await expect(
      trial.go(async () => {
        steps += 1;
        return { did: 'nothing', left: steps > WORKERS ? 0 : 2 };
      })
    ).resolves.toBe('finished');
    expect(slept).toBeLessThanOrEqual(WORKERS);
  });
});
