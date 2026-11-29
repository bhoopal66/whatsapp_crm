/**
 * A note-taker session's status: Vexa's meeting status, mapped onto the
 * CHECK list of notetaker_sessions.status (migration 342). Change one,
 * change both.
 */
export const SESSION_STATUSES = [
  'requested',
  'joining',
  'awaiting_admission',
  'needs_help',
  'active',
  'stopping',
  'completed',
  'failed',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/** Still in the meeting (or on its way): the partial unique index's list. */
export const LIVE_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'requested',
  'joining',
  'awaiting_admission',
  'needs_help',
  'active',
  'stopping',
]);

export const isLive = (s: SessionStatus) => LIVE_STATUSES.has(s);

export const NOTES_STATUSES = [
  'none',
  'pending',
  'ready',
  'empty',
  'failed',
] as const;
export type NotesStatus = (typeof NOTES_STATUSES)[number];

/**
 * Vexa's status (`requested`, `joining`, `awaiting_admission`, `active`,
 * `needs_human_help` / `needs_help`, `stopping`, `completed`, `failed`)
 * as ours; null for one we do not know, which leaves the row as it is.
 */
export function fromVexaStatus(raw: unknown): SessionStatus | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'needs_human_help' || s === 'needs_help') return 'needs_help';
  return (SESSION_STATUSES as readonly string[]).includes(s)
    ? (s as SessionStatus)
    : null;
}
