import { describe, expect, it } from 'vitest';

import {
  applyResult,
  nextMembersAsk,
  nextPollDelay,
  NO_SNAPSHOT_POLL_MS,
  POLL_MS,
  type MembersAsk,
  type MonitorState,
  type PollResult,
} from './poll';
import type { ServerMonitorView } from './view-types';

const view = { at: 1, ageMs: 0 } as unknown as ServerMonitorView;
const ready: PollResult = { kind: 'ready', view, receivedAt: 5 };

const loading: MonitorState = {
  load: { kind: 'loading' },
  refreshFailed: false,
};
const showing: MonitorState = { load: ready, refreshFailed: false };

describe('nextPollDelay', () => {
  it('asks again in 15 s after a good answer', () => {
    expect(nextPollDelay(ready)).toBe(15_000);
    expect(POLL_MS).toBe(15_000);
  });

  it('asks more slowly while there is no snapshot', () => {
    expect(nextPollDelay({ kind: 'no_snapshot' })).toBe(NO_SNAPSHOT_POLL_MS);
    expect(NO_SNAPSHOT_POLL_MS).toBeGreaterThan(POLL_MS);
  });

  it('stops for good when the page is not switched on', () => {
    expect(nextPollDelay({ kind: 'not_available' })).toBeNull();
  });

  it('stops for good when signed out or no longer an admin', () => {
    expect(nextPollDelay({ kind: 'unauthorized' })).toBeNull();
  });

  it('asks again in 15 s after any other failure', () => {
    expect(nextPollDelay({ kind: 'failed' })).toBe(15_000);
  });
});

describe('applyResult', () => {
  it('shows a good answer and clears the refresh notice', () => {
    const next = applyResult(
      { load: ready, refreshFailed: true },
      { kind: 'ready', view, receivedAt: 9 }
    );
    expect(next).toEqual({
      load: { kind: 'ready', view, receivedAt: 9 },
      refreshFailed: false,
    });
  });

  it('keeps the last good figures when a refresh fails', () => {
    const next = applyResult(showing, { kind: 'failed' });
    expect(next.load).toBe(showing.load);
    expect(next.refreshFailed).toBe(true);
  });

  it('does not invent figures when nothing good came before', () => {
    const next = applyResult(loading, { kind: 'failed' });
    expect(next.load).toEqual({ kind: 'failed' });
  });

  it('replaces the figures with the not-available and no-snapshot states', () => {
    expect(applyResult(showing, { kind: 'not_available' }).load).toEqual({
      kind: 'not_available',
    });
    const none = applyResult(showing, { kind: 'no_snapshot' });
    expect(none.load).toEqual({ kind: 'no_snapshot' });
    expect(none.refreshFailed).toBe(false);
  });

  it('shows the could-not-load state on 401 or 403, even over good figures', () => {
    const next = applyResult(showing, { kind: 'unauthorized' });
    expect(next).toEqual({ load: { kind: 'failed' }, refreshFailed: false });
  });
});

describe('nextMembersAsk', () => {
  const events = ['start', 'settled', 'aborted'] as const;
  const expected: Record<
    MembersAsk,
    Record<(typeof events)[number], MembersAsk>
  > = {
    idle: { start: 'asking', settled: 'idle', aborted: 'idle' },
    asking: { start: 'asking', settled: 'done', aborted: 'idle' },
    done: { start: 'done', settled: 'done', aborted: 'done' },
  };

  for (const state of ['idle', 'asking', 'done'] as const) {
    for (const event of events) {
      it(`${state} + ${event} -> ${expected[state][event]}`, () => {
        expect(nextMembersAsk(state, event)).toBe(expected[state][event]);
      });
    }
  }
});
