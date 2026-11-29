/**
 * My uploads (release 036): the summary line, the filter chips with
 * their counts, the search, the day headings and the one action a row
 * offers. Pure. Days are Dubai days, whatever the viewer's time zone,
 * because the desk works on Dubai's calendar.
 */
import { normaliseCaseRef } from './case-ref';
import { queueReasonKey } from './intake-form';
import type { ItemState, MyItem } from './store';
import type { UploadPrefill } from './upload-flow';

export const DESK_TIME_ZONE = 'Asia/Dubai';

export type MineFilter = 'all' | ItemState;
/** The chips, in the order they are shown. */
export const MINE_FILTERS: readonly MineFilter[] = [
  'all',
  'untagged',
  'rejected',
  'filed',
  'duplicate',
];

export function filterCounts(
  items: readonly Pick<MyItem, 'state'>[]
): Record<MineFilter, number> {
  const out: Record<MineFilter, number> = {
    all: items.length,
    untagged: 0,
    rejected: 0,
    filed: 0,
    duplicate: 0,
  };
  for (const i of items) out[i.state] += 1;
  return out;
}

/** Reasons the uploader can fix by giving the missing detail. */
const UPLOADER_FIXABLE = new Set([
  'NO_KIND',
  'NO_CASE',
  'NO_CONTACT',
  'NO_FILE',
  'CASE_NOT_FOUND',
]);

/** Does this upload wait for something only its uploader can do? */
export function needsAttention(
  i: Pick<MyItem, 'state' | 'queueReason'>
): boolean {
  if (i.state === 'rejected') return true;
  if (i.state !== 'untagged') return false;
  const k = queueReasonKey(i.queueReason);
  return k !== null && UPLOADER_FIXABLE.has(k);
}

/** 'YYYY-MM-DD' of an instant in Dubai; null for an unreadable date. */
export function dubaiDayKey(iso: string): string | null {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DESK_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(t);
}

function addDays(dayKey: string, days: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

export interface DayGroup<T> {
  dayKey: string;
  heading: 'today' | 'yesterday' | 'date';
  items: T[];
}

/**
 * Newest day first, items newest first within a day. An item with an
 * unreadable date is left out.
 */
export function groupByDay<T extends { receivedAt: string }>(
  items: readonly T[],
  now: Date
): DayGroup<T>[] {
  const today = dubaiDayKey(now.toISOString())!;
  const yesterday = addDays(today, -1);
  const sorted = [...items].sort(
    (a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt)
  );
  const groups = new Map<string, DayGroup<T>>();
  for (const it of sorted) {
    const key = dubaiDayKey(it.receivedAt);
    if (key === null) continue;
    let g = groups.get(key);
    if (!g) {
      g = {
        dayKey: key,
        heading:
          key === today ? 'today' : key === yesterday ? 'yesterday' : 'date',
        items: [],
      };
      groups.set(key, g);
    }
    g.items.push(it);
  }
  return [...groups.values()];
}

export function uploadsToday(
  items: readonly Pick<MyItem, 'receivedAt'>[],
  now: Date
): number {
  const today = dubaiDayKey(now.toISOString());
  return items.filter((i) => dubaiDayKey(i.receivedAt) === today).length;
}

const squash = (s: string) => s.toLowerCase().replace(/[\s\-_.]+/g, '');

/**
 * Every word typed must be found in the case number, the case reference
 * as typed, the file name, the company or the note. Dashes and spaces do
 * not matter, so "tc2600412" finds TC-26-00412-RAK.
 */
export function matchesSearch(
  i: Pick<
    MyItem,
    'caseNumber' | 'caseRef' | 'originalName' | 'companyName' | 'note'
  >,
  query: string
): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [i.caseNumber, i.caseRef, i.originalName, i.companyName, i.note]
    .filter((s): s is string => !!s)
    .flatMap((s) => [s.toLowerCase(), squash(s)]);
  return words.every((w) => {
    const q = squash(w);
    return hay.some((h) => h.includes(w) || (q !== '' && h.includes(q)));
  });
}

export function visibleItems(
  items: readonly MyItem[],
  filter: MineFilter,
  query: string
): MyItem[] {
  return items.filter(
    (i) => (filter === 'all' || i.state === filter) && matchesSearch(i, query)
  );
}

export type RowAction = 'addTag' | 'uploadNew' | null;

/** The one thing to offer on a row. */
export function rowAction(i: Pick<MyItem, 'state'>): RowAction {
  if (i.state === 'untagged') return 'addTag';
  if (i.state === 'rejected') return 'uploadNew';
  return null;
}

/** A rejected upload's case (or new-case details) for the Upload flow. */
export function prefillFromItem(i: MyItem): UploadPrefill | null {
  if (!i.kind) return null;
  if (i.kind === 'new_case')
    return {
      kind: 'new_case',
      bankCode: i.bankCode,
      companyName: i.companyName,
      tradeLicence: i.tradeLicence,
      product: i.product,
    };
  const ref = i.caseNumber ?? (i.caseRef ? normaliseCaseRef(i.caseRef) : null);
  return { kind: i.kind, bankCode: i.bankCode, caseRef: ref };
}
