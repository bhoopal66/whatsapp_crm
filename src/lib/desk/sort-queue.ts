/**
 * The sorting queue's decisions (package 036 part 3), pure so they are
 * tested without a DOM. Filing, opening and rejecting stay the server's;
 * these only decide what the screen offers and when a button may be
 * pressed. Misfiling guards: no case is ever pre-selected (not even the
 * only search result), File needs a chosen case and a chosen kind, a
 * company mismatch needs the case number typed, reject needs a reason.
 */
import type { FriendlyText } from './friendly';
import type { ItemKind, ItemResult } from './store';
import type { TrayCandidate } from './tray';

/** The three kinds, as buttons; none is selected when an item opens. */
export const SORT_KINDS: readonly ItemKind[] = [
  'pending_doc',
  'new_case',
  'info',
];

/** Which form a chosen kind shows: no kind yet still shows the file form. */
export function sortForm(kind: ItemKind | null): 'file' | 'new' {
  return kind === 'new_case' ? 'new' : 'file';
}

/**
 * What a case search leaves on screen: the results, and nothing chosen.
 * A single result is not chosen for the sorter either (design 035).
 */
export function searchOutcome(found: readonly TrayCandidate[]): {
  results: TrayCandidate[];
  pickedId: string | null;
} {
  return { results: [...found], pickedId: null };
}

/** The case the sorter chose among the results, if any. */
export function pickedCase(
  results: readonly TrayCandidate[],
  pickedId: string | null
): TrayCandidate | null {
  if (pickedId === null) return null;
  return results.find((c) => c.caseId === pickedId) ?? null;
}

/** The number shown for a case, which is also the one typed to confirm. */
export function caseLabel(
  c: Pick<TrayCandidate, 'caseId' | 'caseNumber'>
): string {
  return c.caseNumber ?? c.caseId.slice(0, 8);
}

/**
 * A mismatch is confirmed by typing the case's number: the same text,
 * ignoring case and the spaces around it (owner decision 2026-11-28).
 */
export function caseNumberTyped(typed: string, number: string): boolean {
  const want = number.trim().toLowerCase();
  return want !== '' && typed.trim().toLowerCase() === want;
}

/** Quick reject reasons; each fills the editable reason, Other clears it. */
export const REJECT_QUICK = [
  'wrongDocument',
  'notReadable',
  'duplicate',
  'notForBank',
  'other',
] as const;
export type RejectQuick = (typeof REJECT_QUICK)[number];

/** The reason a quick pick writes, from its label; Other leaves it to type. */
export function quickRejectText(key: RejectQuick, label: string): string {
  return key === 'other' ? '' : label;
}

/**
 * The item to focus once one is done and the queue is read again: the
 * next one after it that is still waiting, else the nearest before it,
 * else the first, else none ("All sorted").
 */
export function focusAfter(
  before: readonly { itemId: string }[],
  doneId: string,
  after: readonly { itemId: string }[]
): string | null {
  const still = new Set(after.map((i) => i.itemId));
  const at = before.findIndex((i) => i.itemId === doneId);
  if (at >= 0) {
    for (let k = at + 1; k < before.length; k++)
      if (still.has(before[k].itemId)) return before[k].itemId;
    for (let k = at - 1; k >= 0; k--)
      if (still.has(before[k].itemId)) return before[k].itemId;
  }
  return after[0]?.itemId ?? null;
}

/** "Item n of N" for the focused item, or null when it is not listed. */
export function queuePosition(
  items: readonly { itemId: string }[],
  focusId: string | null
): { n: number; total: number } | null {
  const at = items.findIndex((i) => i.itemId === focusId);
  return at < 0 ? null : { n: at + 1, total: items.length };
}

/** The confirmation line that stays after an action. */
export function sortedLine(
  r: Pick<ItemResult, 'state' | 'caseNumber'>
): FriendlyText {
  if (r.state === 'rejected') return { key: 'queue.done.rejected' };
  if (r.state === 'duplicate') return { key: 'queue.done.duplicate' };
  if (r.state === 'filed' && r.caseNumber)
    return { key: 'queue.done.filed', values: { number: r.caseNumber } };
  return { key: 'queue.done.other' };
}

/**
 * Where focus goes when an action on `doneId` finishes. An action can
 * finish late: if the sorter has already moved to another item, focus
 * stays where they are (moving it would remount the panel they are
 * typing in). Otherwise the next waiting item, as `focusAfter`.
 */
export function focusAfterAction(
  focusedNow: string | null,
  before: readonly { itemId: string }[],
  doneId: string,
  after: readonly { itemId: string }[]
): { move: false } | { move: true; focusId: string | null } {
  if (focusedNow !== doneId) return { move: false };
  return { move: true, focusId: focusAfter(before, doneId, after) };
}

/** Enter in the case search starts one, unless one is already running. */
export function enterStartsSearch(key: string, searching: boolean): boolean {
  return key === 'Enter' && !searching;
}

/**
 * Numbers each case search so only the latest one's reply lands: an
 * older, slower reply arriving last is dropped, not shown.
 */
export function searchSequence(): {
  start: () => number;
  isLatest: (n: number) => boolean;
} {
  let latest = 0;
  return {
    start: () => ++latest,
    isLatest: (n) => n === latest,
  };
}
