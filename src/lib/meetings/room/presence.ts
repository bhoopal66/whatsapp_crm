import type { ParticipantRow } from './types';

/** Clients heartbeat this often (POST /api/meetings/[id]/heartbeat). */
export const HEARTBEAT_INTERVAL_MS = 20_000;

/**
 * A 401/403 ends the call only if the server still refuses this long
 * after the first one. One heartbeat apart is more, so a token that
 * renews itself in between throws nobody out, nor does one refusal either
 * side of any other answer (no answer and a server fault included); a burst of mute toggles in one such moment is less.
 */
export const REFUSED_FOR_MS = 10_000;

/**
 * This client's own beats stopped for longer than this: the device slept.
 * More than a throttled tab's minute, less than the silent-seat sweep's
 * two (lapse.ts), which is what closes a sleeping seat.
 */
export const SLEPT_AFTER_MS = 90_000;

/**
 * What a seat closed under us, with nobody having removed us, means. With
 * beats until now another tab took it: leave. After a gap the sweep closed
 * it while the device slept: take a new one, unless this person is in the
 * meeting from somewhere else by now, whose seat a join would close. The
 * join counts as a beat, so it is one rejoin a sleep.
 */
export function seatClosedAction(s: {
  now: number;
  lastBeatAt: number | null;
  seatedElsewhere: boolean;
}): 'rejoin' | 'leave' {
  const slept = s.lastBeatAt !== null && s.now - s.lastBeatAt > SLEPT_AFTER_MS;
  return slept && !s.seatedElsewhere ? 'rejoin' : 'leave';
}

/** A row whose last heartbeat is older than this is not in the room. */
export const PRESENCE_WINDOW_MS = 60_000;

/**
 * Whether the read of this person's open seats says they are in the meeting
 * from another seat. A failed read is "yes": we cannot tell, and a rejoin
 * that guessed wrong would close the seat taken on their phone, where
 * leaving costs one tap.
 */
export function isSeatedElsewhere(
  read: {
    data: { id: string; last_seen_at: string }[] | null;
    error: unknown;
  },
  seat: string | null,
  nowMs: number
): boolean {
  if (read.error) return true;
  return (read.data ?? []).some(
    (r) =>
      r.id !== seat && nowMs - Date.parse(r.last_seen_at) < PRESENCE_WINDOW_MS
  );
}

/**
 * Present = not left, and heard from within the window. `nowMs` is the
 * server's clock as the browser best knows it (`Date.now() + skew`),
 * because `last_seen_at` is stamped by the database.
 */
export function isPresent(row: ParticipantRow, nowMs: number): boolean {
  if (row.left_at !== null) return false;
  const seen = Date.parse(row.last_seen_at);
  if (Number.isNaN(seen)) return false;
  return nowMs - seen < PRESENCE_WINDOW_MS;
}

/** The present rows, oldest joiner first (a stable tile order). */
export function presentParticipants(
  rows: Iterable<ParticipantRow>,
  nowMs: number
): ParticipantRow[] {
  return [...rows]
    .filter((r) => isPresent(r, nowMs))
    .sort(
      (a, b) =>
        Date.parse(a.joined_at) - Date.parse(b.joined_at) ||
        a.id.localeCompare(b.id)
    );
}

/**
 * Server clock minus browser clock, from a timestamp the database just
 * wrote (our own row's `last_seen_at`, echoed by realtime right after a
 * heartbeat). A browser clock a minute off would otherwise show an
 * empty room, or keep a crashed peer's tile forever. Transit time makes
 * the estimate slightly low, which only ages rows by that much.
 */
export function clockSkewMs(serverIso: string, localNowMs: number): number {
  const server = Date.parse(serverIso);
  return Number.isNaN(server) ? 0 : server - localNowMs;
}

/** When the call went live: the earliest `joined_at` of those present. */
export function liveSince(present: readonly ParticipantRow[]): string | null {
  let best: string | null = null;
  let bestMs = Infinity;
  for (const r of present) {
    const ms = Date.parse(r.joined_at);
    if (!Number.isNaN(ms) && ms < bestMs) {
      bestMs = ms;
      best = r.joined_at;
    }
  }
  return best;
}
