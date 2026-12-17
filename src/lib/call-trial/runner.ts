/**
 * The page's side of a run (docs/call-trial.md): it asks for step after
 * step, a few at a time, until nothing is left, an admin pauses it, or the
 * Together account stops it. No timer and no fetch of its own, so it can
 * be tested; safe for the browser.
 */
import type { StepOutcome, StopReason, TrialRow } from './types';

export type RunEnd = 'finished' | 'paused' | 'failed' | StopReason;

/** Steps asked for at the same time. */
export const WORKERS = 3;
/** Others are still at work, or a call waits for its next try. */
const ASK_AGAIN_MS = 4_000;
const BUSY_MS = 10_000;
const AFTER_ERROR_MS = 5_000;
/** This many errors with no good answer between them end the run. */
const MAX_ERRORS = 4;

export interface RunInput {
  /** 'busy': asked too often; 'error': no usable answer. */
  step: () => Promise<StepOutcome | 'busy' | 'error'>;
  onRow: (row: TrialRow) => void;
  /** Read before each step; a step under way is always finished. */
  paused: () => boolean;
  wait: (ms: number) => Promise<void>;
}

export interface PageRun {
  /** Starts, or goes on with, the run. Null at once when one is going or
   *  the page was left; else how it ended, null when the page was left. */
  go: (step: RunInput['step']) => Promise<RunEnd | null> | null;
  /** Steps under way are finished, no new one is asked for. */
  pause: () => void;
  /** The page is shown, or left: a left one asks for nothing more, also
   *  when a start pressed just before only now answers. */
  shown: (on: boolean) => void;
}

/** The run of one page: never two at once, never one without the page. */
export function pageRun(deps: {
  onRow: RunInput['onRow'];
  /** Reads everything again at the end: steps of an earlier visit or of
   *  another admin's page change calls this run is never told of. */
  reload: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
}): PageRun {
  const now = deps.now ?? Date.now;
  let going = false;
  let paused = false;
  let here = true;
  const off = () => paused || !here;
  const run = async (step: RunInput['step']) => {
    try {
      const end = await runTrial({
        step,
        onRow: deps.onRow,
        paused: off,
        // In slices: Pause does not wait out a long one. By the clock: a
        // tab in the background gets its timers late.
        wait: async (ms) => {
          const until = now() + ms;
          while (now() < until && !off()) await deps.sleep(250);
        },
      });
      if (!here) return null;
      await deps.reload();
      return here ? end : null;
    } finally {
      going = false;
    }
  };
  return {
    go: (step) => {
      if (going || !here) return null;
      going = true;
      paused = false;
      return run(step);
    },
    pause: () => {
      paused = true;
    },
    shown: (on) => {
      here = on;
    },
  };
}

export async function runTrial(input: RunInput): Promise<RunEnd> {
  const run: { end: RunEnd | null; errors: number } = { end: null, errors: 0 };
  const worker = async () => {
    while (run.end === null) {
      if (input.paused()) {
        run.end = 'paused';
        return;
      }
      const got = await input.step();
      if (got === 'busy') {
        await input.wait(BUSY_MS);
      } else if (got === 'error') {
        run.errors += 1;
        if (run.errors >= MAX_ERRORS) run.end ??= 'failed';
        else await input.wait(AFTER_ERROR_MS);
      } else {
        run.errors = 0;
        if (got.did === 'stopped') run.end ??= got.reason;
        else if (got.did !== 'nothing') {
          if (got.row) input.onRow(got.row);
        } else if (got.left === 0) run.end ??= 'finished';
        else await input.wait(ASK_AGAIN_MS);
      }
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  return run.end ?? 'finished';
}
