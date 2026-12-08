/**
 * The chats a list was asked about and left out.
 *
 * RLS streams a team leader every message of their team and an owner or
 * admin every message of the workspace, while their /inbox is My chats.
 * A message event does not say whose chat it belongs to, so the page
 * read the chat to find out, left it out, and read it again at the next
 * message: one read per message of the whole workspace, the pattern that
 * starved the realtime channel before (#105/#106).
 *
 * A chat found outside is remembered and not read again. A conversation
 * event carries the columns the list's rule reads, so it is judged from
 * its payload and corrects the memory either way: a chat assigned to
 * this person is forgotten before it is read.
 *
 * One gap is known and left. A read already in flight when an event
 * brings the chat inside answers with the older row, and the chat is
 * remembered as outside again. It heals at the chat's next conversation
 * event, which every message brings; before this memory existed the
 * same chat waited for its next message in the same way.
 */

/** Past this many ids the memory starts over (a tab left open for days). */
export const OUTSIDE_LIST_MAX = 5_000;

export interface OutsideList {
  has: (id: string) => boolean;
  /** What a payload or a read said about one chat. */
  note: (id: string, inside: boolean) => void;
  clear: () => void;
}

export function createOutsideList(max = OUTSIDE_LIST_MAX): OutsideList {
  const ids = new Set<string>();
  return {
    has: (id) => ids.has(id),
    note(id, inside) {
      if (inside) {
        ids.delete(id);
        return;
      }
      if (!ids.has(id) && ids.size >= max) ids.clear();
      ids.add(id);
    },
    clear: () => ids.clear(),
  };
}

/**
 * A chat the list does not hold is about to be read (a message came in
 * for it, or an event the list wants it for): is it read? Not when it
 * was judged or read before and found outside.
 */
export function readsUnknownChat(outside: OutsideList, id: string): boolean {
  return !outside.has(id);
}

/**
 * A conversation UPDATE for a chat the list does not hold: is the chat
 * read? `inside` is the list's own rule applied to the payload. The
 * verdict is noted first, whatever else holds: a chat outside the list
 * is read neither now nor at its next message, and one that just came
 * inside (assigned to this person) is forgotten before it is read.
 * `worthReading` is the list's other condition, unchanged: the chat
 * needs attention, a signal pinned it, or its last message falls within
 * the loaded window. A list that is not narrowed judges every chat it
 * may show as inside, so it reads exactly when it did before.
 */
export function readsUnknownUpdate(
  outside: OutsideList,
  id: string,
  inside: boolean,
  worthReading: boolean
): boolean {
  outside.note(id, inside);
  return inside && worthReading;
}
