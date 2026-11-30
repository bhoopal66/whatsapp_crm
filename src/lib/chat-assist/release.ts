/**
 * Which Assistant cards to deny when a panel lets go of its answer (a chat
 * or case switch, closing the panel, a new question).
 *
 * A card whose Confirm is in flight (`busyId`) is not yet `done`, but it is
 * not abandoned either: it settles through its own confirm, so denying it
 * here would cancel the action the person just confirmed.
 */
export function cardsToRelease<
  C extends { status: string; done?: unknown; pendingId?: string },
>(cards: readonly C[], busyId: string | null): C[] {
  return cards.filter(
    (c) =>
      c.status === 'pending' &&
      !c.done &&
      !(busyId !== null && c.pendingId === busyId)
  );
}
