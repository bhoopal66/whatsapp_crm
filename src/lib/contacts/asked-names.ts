// Which member names the customer page still has to ask for.
//
// A name is asked once per contact (`asked`). When that read fails the
// id is taken back out so a later render asks again — but the key is
// computed during render, so a permanent error must not turn into a
// loop: a failed id stays out of the wanted list for RETRY_AFTER_MS.

export const NAMES_RETRY_AFTER_MS = 30_000;

export interface AskedNames {
  asked: Set<string>;
  failedAt: Map<string, number>;
}

export function newAskedNames(): AskedNames {
  return { asked: new Set(), failedAt: new Map() };
}

/** True when the key was not asked, or its last failure is old enough. */
export function stillWanted(s: AskedNames, key: string, now: number): boolean {
  if (s.asked.has(key)) return false;
  const failed = s.failedAt.get(key);
  return failed === undefined || now - failed >= NAMES_RETRY_AFTER_MS;
}

export function markAsked(s: AskedNames, keys: string[]): void {
  for (const k of keys) {
    s.asked.add(k);
    s.failedAt.delete(k);
  }
}

/**
 * What the view keeps of an answered read: every id asked for, '' for a
 * person the viewer may not see (migration 449), whose row never comes.
 */
export function answeredNames(
  ids: string[],
  rows: { user_id: string; full_name: string | null }[]
): Record<string, string> {
  const found = new Map(rows.map((p) => [p.user_id, p.full_name]));
  return Object.fromEntries(ids.map((id) => [id, found.get(id) || '']));
}

/** The kept names as the page shows them. */
export function shownNames(
  kept: Record<string, string>,
  colleague: string
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(kept).map(([id, name]) => [id, name || colleague])
  );
}

/** The read failed: ask again, but not before the retry delay. */
export function markFailed(s: AskedNames, keys: string[], now: number): void {
  for (const k of keys) {
    s.asked.delete(k);
    s.failedAt.set(k, now);
  }
}
