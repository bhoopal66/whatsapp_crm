import type { ServerMonitorView } from './view-types';

/** Ask again this soon after a good answer or a failure. */
export const POLL_MS = 15_000;
/** The collector has written nothing yet: no need to ask as often. */
export const NO_SNAPSHOT_POLL_MS = 30_000;

/** What one request to `GET /api/server-monitor` came back with. */
export type PollResult =
  | { kind: 'ready'; view: ServerMonitorView; receivedAt: number }
  | { kind: 'not_available' }
  | { kind: 'no_snapshot' }
  // 401 or 403: signed out, or no longer an admin.
  | { kind: 'unauthorized' }
  // Network error, 429, 500 and anything else.
  | { kind: 'failed' };

/** What the panel shows. */
export type MonitorLoad =
  | { kind: 'loading' }
  | { kind: 'ready'; view: ServerMonitorView; receivedAt: number }
  | { kind: 'not_available' }
  | { kind: 'no_snapshot' }
  | { kind: 'failed' };

export type MonitorState = {
  load: MonitorLoad;
  /** True while the figures on screen are older than the last request. */
  refreshFailed: boolean;
};

/** Milliseconds until the next request, or null to stop for good. */
export function nextPollDelay(result: PollResult): number | null {
  switch (result.kind) {
    case 'ready':
    case 'failed':
      return POLL_MS;
    case 'no_snapshot':
      return NO_SNAPSHOT_POLL_MS;
    case 'not_available':
    case 'unauthorized':
      return null;
  }
}

/**
 * The state after an answer. Only a plain failure keeps the last good
 * figures (and says they could not be refreshed); every other answer
 * replaces what was on screen. A failure with nothing good before it shows
 * the "could not load" state: no figures are made up.
 */
export function applyResult(
  previous: MonitorState,
  result: PollResult
): MonitorState {
  switch (result.kind) {
    case 'ready':
    case 'not_available':
    case 'no_snapshot':
      return { load: result, refreshFailed: false };
    case 'unauthorized':
      return { load: { kind: 'failed' }, refreshFailed: false };
    case 'failed':
      return {
        load: previous.load.kind === 'ready' ? previous.load : result,
        refreshFailed: true,
      };
  }
}

/** Where the one read of the member list stands, for one mount. */
export type MembersAsk = 'idle' | 'asking' | 'done';

/**
 * The member list is read at most once per mount. A read that settles
 * (answered or failed) is final; only one aborted before it settled (an
 * unmount, or a development remount) may be asked again.
 */
export function nextMembersAsk(
  state: MembersAsk,
  event: 'start' | 'settled' | 'aborted'
): MembersAsk {
  if (state === 'idle' && event === 'start') return 'asking';
  if (state === 'asking' && event === 'settled') return 'done';
  if (state === 'asking' && event === 'aborted') return 'idle';
  return state;
}
