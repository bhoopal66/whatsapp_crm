/**
 * Which rows the Inbox list holds are no longer ours to see. A chat
 * handed away sends no event the old holder can read and never comes
 * back in a delta, so its row stayed, with its last message, until a
 * full reload. After a delta the held ids are asked for again: RLS
 * answers with the ones still visible.
 *
 * My chats is narrower than RLS, so there a chat can also leave the list
 * while it stays readable: see {@link heldAnswer}.
 */

import { inRestrictedInbox, type RestrictableRow } from './pagination';

/** The columns {@link heldAnswer} reads of a held row. */
export const HELD_CHECK_COLUMNS = 'id, assigned_agent_id, personal_owner_id';

/** What one read of a held check learned about the ids it asked for. */
export interface HeldAnswer {
  /** Still readable: row-level security returned them. */
  visible: string[];
  /**
   * Of those, the chats this list shows though its rule lists them no
   * longer. They are read again, never dropped ({@link heldAnswer}).
   */
  left: string[];
}

/**
 * What the rows a held check read back say about the list.
 *
 * Every row read back is still readable. For a list that shows all RLS
 * returns, that is the whole answer. My chats (`restrictToUserId`) is
 * narrower than RLS for a team leader and up: a chat handed to someone
 * else while the tab was away is still read back, and the delta, which
 * asks with the list's own rule, never brings its new row. Such a chat
 * has `left`. It is not gone: dropping it closes it under its reader
 * with "This chat is no longer yours" while they can still read it. Its
 * row is read again instead, and the fresh row leaves the list by the
 * list's own filter, as a live update would have had it do.
 *
 * Only a chat the list still shows is reported (`heldRow` is the row the
 * list holds): once its fresh row is held, the next check has nothing to
 * read again.
 */
export function heldAnswer(
  rows: readonly RestrictableRow[],
  heldRow: (id: string) => RestrictableRow | undefined,
  restrictToUserId: string | null,
  sharedConversationIds: readonly string[]
): HeldAnswer {
  const visible = rows.map((row) => row.id);
  if (!restrictToUserId) return { visible, left: [] };
  const listed = (row: RestrictableRow) =>
    inRestrictedInbox(row, restrictToUserId, sharedConversationIds);
  const left = rows
    .filter((row) => {
      if (listed(row)) return false;
      const held = heldRow(row.id);
      return !!held && listed(held);
    })
    .map((row) => row.id);
  return { visible, left };
}

/** Least time between two checks. */
export const HELD_CHECK_GAP_MS = 60_000;

/** Ids per read, so the URL stays short. */
export const HELD_CHECK_CHUNK = 150;

export interface HeldCheck {
  run: () => Promise<void>;
  stop: () => void;
}

export function createHeldCheck({
  held,
  read,
  drop,
  refresh,
  signedIn,
  now = Date.now,
}: {
  held: () => Iterable<string>;
  /** What became of these ids; rejects when the read failed. */
  read: (ids: string[]) => Promise<HeldAnswer>;
  /** No longer readable: out of the list, and an open one closes. */
  drop: (ids: string[]) => void;
  /** Still readable, but the list shows them no longer: read again. */
  refresh: (ids: string[]) => void;
  /** Whether the same person is still signed in. */
  signedIn: () => Promise<boolean>;
  now?: () => number;
}): HeldCheck {
  let last: number | null = null;
  let stopped = false;
  return {
    async run() {
      if (stopped || (last !== null && now() - last < HELD_CHECK_GAP_MS)) {
        return;
      }
      const ids = [...held()];
      if (ids.length === 0) return;
      last = now();
      const chunks: string[][] = [];
      for (let i = 0; i < ids.length; i += HELD_CHECK_CHUNK) {
        chunks.push(ids.slice(i, i + HELD_CHECK_CHUNK));
      }
      const ask = async () => {
        const answers = await Promise.all(chunks.map(read));
        return {
          visible: new Set(answers.flatMap((answer) => answer.visible)),
          left: answers.flatMap((answer) => answer.left),
        };
      };
      let answer: Awaited<ReturnType<typeof ask>>;
      try {
        answer = await ask();
        // None at all is also what a lost session answers: every chat is
        // handed over only when it answers so twice, signed in.
        if (!stopped && answer.visible.size === 0) {
          if (!(await signedIn())) return;
          answer = await ask();
        }
      } catch {
        // Unknown, so nothing goes; the next delta asks again.
        last = null;
        return;
      }
      if (stopped) return;
      const { visible } = answer;
      const gone = ids.filter((id) => !visible.has(id));
      if (gone.length > 0) drop(gone);
      // Never both: a chat is dropped only when it cannot be read.
      const left = answer.left.filter((id) => visible.has(id));
      if (left.length > 0) refresh(left);
    },
    stop() {
      stopped = true;
    },
  };
}
