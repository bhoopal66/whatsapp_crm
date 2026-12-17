// Who is named inside a call. The staff list holds only the people the
// viewer may see (migration 449), but a call is no place for a nameless
// voice: `meeting_people` names everybody who took a seat in the meeting,
// for somebody sitting in it. The answer is kept with the held call.

export interface CallPerson {
  /** '' when the database was asked and named nobody. */
  name: string;
  avatarUrl: string | null;
}

export type CallPeople = Record<string, CallPerson>;

/** A row of `meeting_people`. */
export interface CallPersonRow {
  user_id: string;
  full_name: string | null;
  avatar_url: string | null;
}

/** Everybody a call puts on screen: in it, in its chat and its notices
 *  (one may be gone again before their name is here), and its host. */
export function callUserIds(call: {
  participants: readonly { user_id: string }[];
  chat: readonly { userId: string }[];
  notices: readonly { id: string; userId?: string }[];
  meeting: { host_user_id: string } | null;
}): string[] {
  const ids = [
    ...call.participants.map((p) => p.user_id),
    ...[...call.chat, ...call.notices].flatMap((x) => x.userId ?? []),
    ...(call.meeting ? [call.meeting.host_user_id] : []),
  ];
  return [...new Set(ids)].sort();
}

/**
 * The kept people after an answer, or after a read that failed (null).
 * `kept` itself when nothing changed: a read that keeps failing renders
 * nothing again.
 */
export function withCallPeople(
  kept: CallPeople,
  asked: readonly string[],
  rows: readonly CallPersonRow[] | null
): CallPeople {
  const next = { ...kept };
  for (const id of asked) next[id] ??= { name: '', avatarUrl: null };
  for (const row of rows ?? [])
    next[row.user_id] = {
      name: row.full_name ?? '',
      avatarUrl: row.avatar_url,
    };
  const same = Object.keys(next).every(
    (id) =>
      kept[id]?.name === next[id].name &&
      kept[id]?.avatarUrl === next[id].avatarUrl
  );
  return same ? kept : next;
}

const FIRST_RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 60_000;

/** The wait before the next try, after `failed` reads that failed. */
export const retryDelay = (failed: number) =>
  Math.min(FIRST_RETRY_MS * 2 ** (failed - 1), LONGEST_RETRY_MS);
