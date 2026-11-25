// The "messages are waiting" answer of a number's DELETE belongs to the
// number it was asked for. A late answer for number A must not turn the
// removal dialog of number B into "Remove anyway" (force=1), which skips
// B's own count.

export interface WaitingAnswer {
  id: string;
  count: number;
}

/** The count to show for the open dialog, or null when it is not its own. */
export function waitingFor(
  removing: { id: string } | null,
  waiting: WaitingAnswer | null
): number | null {
  return removing && waiting && waiting.id === removing.id
    ? waiting.count
    : null;
}
