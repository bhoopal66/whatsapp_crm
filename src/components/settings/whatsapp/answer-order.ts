/**
 * Which answer is the newest. Two reads of the same thing can come back in
 * the wrong order, and a read asked before a save still holds what the save
 * replaced: neither may put old values back on the screen.
 */
export function answerOrder() {
  let asked = 0;
  let shown = 0;
  return {
    /** Before a read: its place in the order. */
    ask: (): number => ++asked,
    /** Its answer is in: false when the screen shows something newer. */
    take(place: number): boolean {
      if (place < shown) return false;
      shown = place;
      return true;
    },
    /** A save went through: whatever was asked before it is out of date. */
    saved(): void {
      shown = ++asked;
    },
  };
}
