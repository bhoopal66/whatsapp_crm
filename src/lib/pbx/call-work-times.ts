/**
 * The Call report's "First and last calls" (migration 397): when each
 * person made or took their first and their last call on each local day,
 * so a manager can see when people start and finish work.
 *
 * pbx_call_work_times decides who counts on a call (internal calls too,
 * never a phone that only rang) and whose rows the caller gets; this file
 * only reads its answer and shapes it for the section. Pure: no I/O.
 */
import type { CsvCell } from '@/lib/csv/build';
import type {
  CallMatrixPerson,
  CallMatrixRange,
  CallMatrixScope,
} from './call-matrix';
import { zoneDay } from './call-stats-ui';

/** One person's calls on one local day. */
export interface CallWorkDay {
  userId: string;
  /** The local day, YYYY-MM-DD. */
  day: string;
  /** When the first and the last call started (ISO). */
  firstAt: string;
  lastAt: string;
  /** The latest end of a call that started that day; never before lastAt. */
  lastEnd: string;
  /** The calls they took part in, and those of them between colleagues. */
  calls: number;
  internal: number;
}

export interface CallWorkTimes {
  scope: CallMatrixScope;
  days: CallWorkDay[];
}

/** Why the section has nothing: 397 is not applied, or the read failed. */
export type CallWorkTimesError = 'migration' | 'failed';

const SCOPES: readonly string[] = ['workspace', 'team', 'self'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Postgres' timestamp text as ISO, or null. */
function instant(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const at = new Date(v);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

const count = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0
    ? Math.floor(n)
    : 0;
};

/**
 * pbx_call_work_times' JSON. Null when it is not that object at all; a
 * row that cannot be read (no person, day or times) is left out.
 */
export function parseCallWorkTimes(data: unknown): CallWorkTimes | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data))
    return null;
  const r = data as Record<string, unknown>;
  if (typeof r.scope !== 'string' || !SCOPES.includes(r.scope)) return null;
  const days: CallWorkDay[] = [];
  for (const row of Array.isArray(r.days) ? r.days : []) {
    if (!Array.isArray(row)) continue;
    const [userId, day, first, last, end, calls, internal] = row as unknown[];
    const firstAt = instant(first);
    const lastAt = instant(last);
    if (typeof userId !== 'string' || !userId) continue;
    if (typeof day !== 'string' || !DAY.test(day)) continue;
    if (!firstAt || !lastAt || lastAt < firstAt) continue;
    const lastEnd = instant(end);
    const all = count(calls);
    days.push({
      userId,
      day,
      firstAt,
      lastAt,
      lastEnd: lastEnd && lastEnd > lastAt ? lastEnd : lastAt,
      calls: Math.max(1, all),
      internal: Math.min(count(internal), Math.max(1, all)),
    });
  }
  return { scope: r.scope as CallMatrixScope, days };
}

const clocks = new Map<string, Intl.DateTimeFormat>();

/** Minutes after local midnight (0–1439) of an instant in `timeZone`. */
export function clockMinutes(iso: string, timeZone: string): number {
  let clock = clocks.get(timeZone);
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    clocks.set(timeZone, clock);
  }
  let minutes = 0;
  for (const part of clock.formatToParts(new Date(iso))) {
    if (part.type === 'hour') minutes += Number(part.value) * 60;
    if (part.type === 'minute') minutes += Number(part.value);
  }
  return minutes;
}

/**
 * How many local days after `day` an instant falls, 0 on the day itself:
 * a call that ran past midnight ended on the next day, and its end read
 * alone would look like an early morning.
 */
export function daysAfter(day: string, iso: string, timeZone: string): number {
  const from = Date.parse(`${day}T00:00:00Z`);
  const to = Date.parse(`${zoneDay(iso, timeZone)}T00:00:00Z`);
  return Math.max(0, Math.round((to - from) / 86_400_000));
}

/** The middle value; of an even count, the mean of the middle two. */
export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export interface WorkTimesRow {
  person: CallMatrixPerson;
  /** Their days with a call, by local day (YYYY-MM-DD). */
  days: ReadonlyMap<string, CallWorkDay>;
  /** How many of the period's days had a call. */
  active: number;
  calls: number;
  internal: number;
  /**
   * The usual clock time of the first and of the last call: the median
   * over the days with calls, in minutes after local midnight (one day:
   * that day's own times). Null without calls.
   */
  usualFirst: number | null;
  usualLast: number | null;
}

export type WorkTimesSortKey = 'name' | 'first' | 'last';
export interface WorkTimesSort {
  key: WorkTimesSortKey;
  desc: boolean;
}
export const WORK_TIMES_SORT: WorkTimesSort = { key: 'name', desc: false };

/** The next sort when a column's heading is pressed. */
export const nextWorkTimesSort = (
  now: WorkTimesSort,
  key: WorkTimesSortKey
): WorkTimesSort => ({ key, desc: now.key === key ? !now.desc : false });

const byName = (a: WorkTimesRow, b: WorkTimesRow) => {
  const x = a.person.name?.toLowerCase() ?? null;
  const y = b.person.name?.toLowerCase() ?? null;
  if (x === y) return a.person.userId < b.person.userId ? -1 : 1;
  if (x === null) return 1;
  if (y === null) return -1;
  return x < y ? -1 : 1;
};

/**
 * A row per listed person, in the asked order. People without calls
 * keep their row (the section decides whether to show it) and always
 * come last when sorting by a time. A day outside the period is ignored.
 */
export function workTimesRows(
  people: readonly CallMatrixPerson[],
  times: CallWorkTimes,
  range: Pick<CallMatrixRange, 'days' | 'timeZone'>,
  sort: WorkTimesSort = WORK_TIMES_SORT
): WorkTimesRow[] {
  const inPeriod = new Set(range.days);
  const byUser = new Map<string, Map<string, CallWorkDay>>();
  for (const d of times.days) {
    if (!inPeriod.has(d.day)) continue;
    let own = byUser.get(d.userId);
    if (!own) byUser.set(d.userId, (own = new Map()));
    own.set(d.day, d);
  }
  const rows = people.map((person): WorkTimesRow => {
    const days = byUser.get(person.userId) ?? new Map<string, CallWorkDay>();
    const all = [...days.values()];
    return {
      person,
      days,
      active: all.length,
      calls: all.reduce((n, d) => n + d.calls, 0),
      internal: all.reduce((n, d) => n + d.internal, 0),
      usualFirst: median(
        all.map((d) => clockMinutes(d.firstAt, range.timeZone))
      ),
      usualLast: median(all.map((d) => clockMinutes(d.lastAt, range.timeZone))),
    };
  });
  const time = (r: WorkTimesRow) =>
    sort.key === 'first' ? r.usualFirst : r.usualLast;
  return rows.sort((a, b) => {
    if (sort.key === 'name') return sort.desc ? byName(b, a) : byName(a, b);
    const x = time(a);
    const y = time(b);
    if (x === null || y === null)
      return x === y ? byName(a, b) : x === null ? 1 : -1;
    if (x === y) return byName(a, b);
    return sort.desc ? y - x : x - y;
  });
}

export interface WorkTimesCsvLabels {
  person: string;
  extension: string;
  team: string;
  day: string;
  first: string;
  last: string;
  finished: string;
  calls: string;
  internal: string;
  unnamed: string;
  /** A team's name by id; empty for none. */
  teamName: (id: string | null) => string;
  /** A stored time as the section shows it. */
  time: (iso: string) => string;
}

/**
 * The section as a sheet: a line per person and day of the period up to
 * `today`, the times left empty on a day without calls, so an absence is
 * a visible line and not a missing one. An end on a later day carries
 * its day.
 */
export function workTimesCsv(
  rows: readonly WorkTimesRow[],
  range: Pick<CallMatrixRange, 'days' | 'today' | 'timeZone'>,
  L: WorkTimesCsvLabels
): { header: string[]; rows: CsvCell[][] } {
  const header = [
    L.person,
    L.extension,
    L.team,
    L.day,
    L.first,
    L.last,
    L.finished,
    L.calls,
    L.internal,
  ];
  const lines: CsvCell[][] = [];
  for (const r of rows)
    for (const day of range.days) {
      if (day > range.today) continue;
      const d = r.days.get(day);
      lines.push([
        r.person.name ?? L.unnamed,
        r.person.extension ?? '',
        L.teamName(r.person.teamId),
        day,
        d ? L.time(d.firstAt) : '',
        d ? L.time(d.lastAt) : '',
        !d
          ? ''
          : daysAfter(day, d.lastEnd, range.timeZone) > 0
            ? `${zoneDay(d.lastEnd, range.timeZone)} ${L.time(d.lastEnd)}`
            : L.time(d.lastEnd),
        d ? d.calls : 0,
        d ? d.internal : 0,
      ]);
    }
  return { header, rows: lines };
}
