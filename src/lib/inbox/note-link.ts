/**
 * A link that opens a chat at one of its notes (`/inbox?c=<chat>&note=<id>`):
 * the morning brief's walk-through sends somebody who was mentioned in a
 * note straight to it. The thread scrolls the note into view once and
 * marks it; a note it has not loaded (or cannot see) is simply not found.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const NOTE_PARAM = 'note';

/** The DOM id of a note drawn in the thread. */
export function noteAnchorId(noteId: string): string {
  return `chat-note-${noteId}`;
}

/** The note a `?note=` value names, or null when it names none. */
export function noteToShow(param: string | null | undefined): string | null {
  const v = param?.trim() ?? '';
  return UUID.test(v) ? v.toLowerCase() : null;
}

export function chatHref(conversationId: string, noteId?: string | null) {
  const base = `/inbox?c=${encodeURIComponent(conversationId)}`;
  const note = noteToShow(noteId);
  return note ? `${base}&${NOTE_PARAM}=${note}` : base;
}
