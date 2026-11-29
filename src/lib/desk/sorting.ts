/**
 * Pure rules of the redesigned sorting queue (release/036): the plain
 * sentence for why an item is waiting, keyboard actions, quick reject
 * reasons, batch filing and the File button's "why off" code. Nothing
 * here does I/O; the screen (`sorting-queue.tsx`, `sort-panel.tsx`)
 * only draws what these functions decide.
 *
 * Rules that must not move: no case is ever pre-selected, File needs a
 * case and a kind, a company mismatch needs the case number typed, and a
 * reject needs a reason.
 */
import { normaliseCaseRef } from './case-ref';
import { captionCodeOf } from './case-number';
import { BUILTIN_DOC_LABELS, docTypeOptions, type DocType } from './doc-types';
import { sortFileBlock } from './form-hints';
import { sameCompany } from './intake-form';
import type { ItemKind, QueueItem } from './store';
import type { TrayCandidate } from './tray';

// ---------- why the item is here ----------

/** Every `queue_reason` code migration 220 writes. */
export const SORTING_REASON_CODES = [
  'NO_KIND',
  'NO_CASE',
  'NO_CONTACT',
  'NO_FILE',
  'CASE_NOT_FOUND',
  'BANK_MISMATCH',
  'CASE_EXISTS_NAME_MISMATCH',
] as const;

export type SortingReasonKey =
  | 'noKind'
  | 'noCase'
  | 'noCompany'
  | 'noContact'
  | 'noFile'
  | 'caseNotFound'
  | 'bankMismatch'
  | 'nameMismatch'
  | 'generic';

/**
 * The i18n key (under `DeskSorting.why`) of the sentence for a queue
 * reason. `NO_CASE` reads differently for a new case ("no company was
 * given": the licence, company, bank or product is missing) than for a
 * document ("did not say which case"). Anything else, a refusal hint
 * such as `CASE_OPEN_FAILED` or no reason at all, is the generic line.
 */
export function sortingReasonKey(
  reason: string | null,
  kind: ItemKind | null
): SortingReasonKey {
  switch (reason) {
    case 'NO_KIND':
      return 'noKind';
    case 'NO_CASE':
      return kind === 'new_case' ? 'noCompany' : 'noCase';
    case 'NO_CONTACT':
      return 'noContact';
    case 'NO_FILE':
      return 'noFile';
    case 'CASE_NOT_FOUND':
      return 'caseNotFound';
    case 'BANK_MISMATCH':
      return 'bankMismatch';
    case 'CASE_EXISTS_NAME_MISMATCH':
      return 'nameMismatch';
    default:
      return 'generic';
  }
}

// ---------- keyboard ----------

export type SortingKeyAction = 'next' | 'prev' | 'file' | 'reject';

/**
 * What a key press means in the queue. Nothing while typing in a field or
 * on a button/link (Enter already acts there), and nothing with a
 * modifier held, so browser shortcuts keep working.
 */
export function sortingKeyAction(e: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  targetTag?: string | null;
  editable?: boolean;
}): SortingKeyAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const tag = (e.targetTag ?? '').toLowerCase();
  if (e.editable) return null;
  if (['input', 'textarea', 'select'].includes(tag)) return null;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (k === 'j' || k === 'ArrowDown') return 'next';
  if (k === 'k' || k === 'ArrowUp') return 'prev';
  if (k === 'r') return 'reject';
  if (k === 'Enter') return ['button', 'a'].includes(tag) ? null : 'file';
  return null;
}

/** The index after a move, held inside the list. */
export function moveFocus(
  index: number,
  delta: 1 | -1,
  length: number
): number {
  if (length <= 0) return 0;
  return Math.min(length - 1, Math.max(0, index + delta));
}

/**
 * Where focus goes after the list reloads: the same item if it is still
 * there, else the one that took its place (same index, held in range).
 */
export function refocus(
  before: readonly { itemId: string }[],
  after: readonly { itemId: string }[],
  focusedId: string | null
): string | null {
  if (after.length === 0) return null;
  if (focusedId && after.some((i) => i.itemId === focusedId)) return focusedId;
  const was = Math.max(
    0,
    before.findIndex((i) => i.itemId === focusedId)
  );
  return after[Math.min(was, after.length - 1)]!.itemId;
}

// ---------- filter by bank ----------

/** `null` is "all banks", '' the no-bank queue. */
export type BankFilter = string | null;

export function bankFilterCounts(
  items: readonly QueueItem[]
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const i of items) {
    const k = i.queueBankCode ?? '';
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

export function filterByBank(
  items: readonly QueueItem[],
  f: BankFilter
): QueueItem[] {
  if (f === null) return [...items];
  return items.filter((i) => (i.queueBankCode ?? '') === f);
}

// ---------- document type chips ----------

/** The workspace's labels first; the built-in names while they load. */
export function docTypeChips(
  types: readonly DocType[],
  current: string
): { value: string; label: string }[] {
  const base: DocType[] =
    types.length > 0
      ? [...types]
      : Object.entries(BUILTIN_DOC_LABELS).map(([key, label]) => ({
          key,
          label,
        }));
  return docTypeOptions(base, current);
}

// ---------- reject ----------

export const REJECT_CHIPS = [
  'wrongDocument',
  'notReadable',
  'duplicate',
  'notForBank',
] as const;
export type RejectChip = (typeof REJECT_CHIPS)[number];

/**
 * The reason the uploader will read: the chosen quick reason's words,
 * with anything typed in "Other" after it. Empty when nothing is given
 * (a reject then stays blocked: it always needs a reason).
 */
export function buildRejectReason(
  chipText: string | null,
  other: string
): string {
  return [chipText?.trim() ?? '', other.trim()].filter((s) => s).join(': ');
}

// ---------- File button ----------

/** Why File is off, as a code for the line beside it; null = allowed. */
export function sortingFileBlock(i: {
  hasCase: boolean;
  hasKind: boolean;
  /** A pending document with no file (the server's NO_FILE). */
  fileMissing?: boolean;
  mismatch: boolean;
  confirmed: boolean;
}): 'noCase' | 'noKind' | 'noFile' | 'confirm' | null {
  const caseBlock = sortFileBlock({
    found: i.hasCase,
    mismatch: i.mismatch,
    confirmed: i.confirmed,
  });
  if (caseBlock === 'noCase') return 'noCase';
  if (!i.hasKind) return 'noKind';
  if (i.fileMissing) return 'noFile';
  return caseBlock;
}

/** Does the item's company differ from the chosen case's? */
export function companyMismatch(
  itemCompany: string | null,
  caseCompany: string | null
): boolean {
  return (
    !!itemCompany?.trim() &&
    !!caseCompany?.trim() &&
    !sameCompany(caseCompany, itemCompany)
  );
}

/** The number typed to confirm a mismatch must be the case's own. */
export function typedCaseNumberMatches(
  typed: string,
  caseNumber: string | null
): boolean {
  if (!caseNumber) return false;
  const t = normaliseCaseRef(typed);
  return t !== '' && t === normaliseCaseRef(caseNumber);
}

// ---------- suggestions (a hook point; nothing fills it today) ----------

export interface CaseSuggestion {
  caseId: string;
  label: string;
  band: 'strong' | 'possible';
  reason: string;
  caseNumber?: string | null;
  company?: string;
  bankCode?: string;
}

export function suggestionToCandidate(s: CaseSuggestion): TrayCandidate {
  return {
    caseId: s.caseId,
    caseNumber: s.caseNumber ?? s.label,
    bankCode: s.bankCode ?? '',
    company: s.company ?? '',
    product: null,
    why: [],
  };
}

// ---------- batch ----------

export const BATCH_WINDOW_MS = 5 * 60_000;

/** A reference a person typed names the case with this number. */
function namesCase(typedRef: string, caseNumber: string): boolean {
  const want = normaliseCaseRef(caseNumber);
  const got = normaliseCaseRef(typedRef);
  if (got === '') return false;
  return got === want || got === captionCodeOf(want);
}

/**
 * Items that can be filed together with the focused one: the same
 * uploader, received within five minutes of it, naming the same case
 * (their own case reference is the chosen case's number or caption
 * code), not a new case, and not a different company. Each is still
 * filed by its own call and listed in the result. The focused item comes
 * first; with no peer the result is empty (no offer).
 */
export function batchGroup(
  items: readonly QueueItem[],
  focused: QueueItem,
  picked: { caseNumber: string | null; company: string } | null
): QueueItem[] {
  if (!picked?.caseNumber) return [];
  const caseNumber = picked.caseNumber;
  const t0 = Date.parse(focused.receivedAt);
  const peers = items.filter((i) => {
    if (i.itemId === focused.itemId) return false;
    if (i.uploadedBy !== focused.uploadedBy) return false;
    if (i.kind === 'new_case') return false;
    if (i.kind === 'pending_doc' && !i.hasFile) return false;
    if (!i.caseRef || !namesCase(i.caseRef, caseNumber)) return false;
    const t = Date.parse(i.receivedAt);
    if (!Number.isFinite(t) || !Number.isFinite(t0)) return false;
    if (Math.abs(t - t0) > BATCH_WINDOW_MS) return false;
    return !companyMismatch(i.companyName, picked.company);
  });
  return peers.length === 0 ? [] : [focused, ...peers];
}

/** The kind a batched peer is filed as: its own, else the chosen one. */
export function batchKind(
  item: QueueItem,
  chosen: 'pending_doc' | 'info'
): 'pending_doc' | 'info' {
  return item.kind === 'info' || item.kind === 'pending_doc'
    ? item.kind
    : chosen;
}

/** The note sent to an uploader from "Ask uploader" (a task for them). */
export function askUploaderTask(
  item: Pick<QueueItem, 'originalName'>,
  note: string,
  titlePrefix: string
): { title: string; note: string } {
  const name = item.originalName?.trim() || '';
  return {
    title: `${titlePrefix}${name ? `: ${name}` : ''}`.slice(0, 300),
    note: note.trim().slice(0, 4000),
  };
}
