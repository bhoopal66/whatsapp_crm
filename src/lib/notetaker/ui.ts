/**
 * Pure helpers for the Meeting notes screen.
 */
import { isLive, type NotesStatus, type SessionStatus } from './status';

export interface ListedSession {
  id: string;
  requested_by: string | null;
  native_meeting_id: string;
  title: string | null;
  contact_id: string | null;
  status: SessionStatus;
  status_detail: string | null;
  notes_status: NotesStatus;
  notes_error: string | null;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

/** The status chip's tone. */
export function statusTone(
  s: SessionStatus
): 'live' | 'done' | 'failed' | 'waiting' {
  if (s === 'failed') return 'failed';
  if (s === 'completed') return 'done';
  if (s === 'active') return 'live';
  return 'waiting';
}

/** Poll while something on screen is still changing. */
export function needsPolling(
  list: readonly Pick<ListedSession, 'status' | 'notes_status'>[]
): boolean {
  return list.some((s) => isLive(s.status) || s.notes_status === 'pending');
}

/** What the session is called on screen: its title, else the Meet code. */
export const sessionName = (
  s: Pick<ListedSession, 'title' | 'native_meeting_id'>
) => s.title?.trim() || s.native_meeting_id;

/** Minutes between two instants, at least 1; null without an end. */
export function durationMinutes(
  start: string,
  end: string | null
): number | null {
  if (!end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms > 0
    ? Math.max(1, Math.round(ms / 60_000))
    : null;
}

/**
 * The session a link names (`/meeting-notes?session=<id>`, as Agent work
 * links a meeting's proposal), when it is among the listed ones; else
 * null. RLS decided the list, so a session the person cannot read is
 * never opened.
 */
export function linkedSession(
  search: string,
  sessions: readonly { id: string }[]
): string | null {
  const wanted = new URLSearchParams(search).get('session')?.toLowerCase();
  if (!wanted) return null;
  return sessions.find((s) => s.id.toLowerCase() === wanted)?.id ?? null;
}
