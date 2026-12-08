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
