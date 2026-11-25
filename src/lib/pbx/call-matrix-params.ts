// The Call report's URL and its periods (module 015, /calls/report).
// Pure and safe for the browser; garbage in the URL is the default.

import { checkCustomDays, zonedMidnight } from '@/lib/pbx/call-report';

export const CALL_REPORT_TABS = [
  'day',
  'week',
  'month',
  'custom',
  'analysis',
] as const;
export type CallReportTab = (typeof CALL_REPORT_TABS)[number];

export const CALL_METRICS = [
  'made',
  'talk',
  'connected',
  'inbound',
  'missed',
  'all',
] as const;
export type CallMetric = (typeof CALL_METRICS)[number];

/** `?team=none`: the people in no team. */
export const NO_TEAM = 'none';

export interface CallSort {
  key: string;
  dir: 'asc' | 'desc';
}

export interface CallReportParams {
  tab: CallReportTab;
  /** Null is today. */
  date: string | null;
  from: string | null;
  to: string | null;
  /** A team id, NO_TEAM, or null for everyone. */
  team: string | null;
  metric: CallMetric;
  rows: 'people' | 'teams';
  /** Columns: week `day` | `hour`, month `day` | `week`. */
  by: 'day' | 'hour' | 'week';
  q: string;
  /** Null: the metric's total, biggest first. */
  sort: CallSort | null;
  hours: 'work' | 'all';
}

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const FIXED_SORT_KEYS = [
  'name',
  ...CALL_METRICS,
  'rate',
  'first',
  'last',
  'average',
  'delta',
  'members',
  'active',
  'perPerson',
] as const;
const COLUMN_KEY = /^(h([01]?\d|2[0-3])|d\d{4}-\d{2}-\d{2}|w\d{1,2})$/;

const oneOf = <T extends string>(
  list: readonly T[],
  v: string | null,
  fallback: T
): T =>
  (list as readonly (string | null)[]).includes(v) ? (v as T) : fallback;

/** A real YYYY-MM-DD, or null (30 February is not one). */
export function readDay(v: string | null | undefined): string | null {
  return v && checkCustomDays(v, v) === null ? v : null;
}

function readSort(v: string | null): CallSort | null {
  if (!v) return null;
  const dir = v.startsWith('-') ? 'desc' : 'asc';
  const key = dir === 'desc' ? v.slice(1) : v;
  return (FIXED_SORT_KEYS as readonly string[]).includes(key) ||
    COLUMN_KEY.test(key)
    ? { key, dir }
    : null;
}

export function readCallReportParams(
  get: (key: string) => string | null
): CallReportParams {
  // A link to the report before it had tabs (`?period=…&user=…`) is the
  // Analysis tab's.
  const legacy = !get('tab') && (get('period') || get('user'));
  const tab = legacy ? 'analysis' : oneOf(CALL_REPORT_TABS, get('tab'), 'day');
  const days =
    tab === 'custom' && checkCustomDays(get('from'), get('to')) === null;
  const team = get('team');
  return {
    tab,
    date: readDay(get('date')),
    from: days ? get('from') : null,
    to: days ? get('to') : null,
    team: team === NO_TEAM || (team && UUID_RE.test(team)) ? team : null,
    metric: oneOf(CALL_METRICS, get('metric'), 'made'),
    rows: oneOf(['people', 'teams'] as const, get('rows'), 'people'),
    by: oneOf(['day', 'hour', 'week'] as const, get('by'), 'day'),
    q: (get('q') ?? '').slice(0, 80),
    sort: readSort(get('sort')),
    hours: oneOf(['work', 'all'] as const, get('hours'), 'work'),
  };
}

/** The query string, without `?`; what is a default is left out. */
export function callReportSearch(p: CallReportParams): string {
  const q = new URLSearchParams();
  const put = (k: string, v: string | null, dflt: string | null = null) => {
    if (v && v !== dflt) q.set(k, v);
  };
  put('tab', p.tab, 'day');
  if (p.tab === 'custom') {
    put('from', p.from);
    put('to', p.to);
  } else put('date', p.date);
  put('team', p.team);
  put('metric', p.metric, 'made');
  put('rows', p.rows, 'people');
  put('by', p.by, 'day');
  put('q', p.q.trim());
  if (p.sort) put('sort', `${p.sort.dir === 'desc' ? '-' : ''}${p.sort.key}`);
  put('hours', p.hours, 'work');
  return q.toString();
}

/** The matrix request; null while a custom period has no days. */
export function callMatrixQuery(
  p: CallReportParams,
  tz: string
): string | null {
  if (p.tab === 'analysis') return null;
  const q = new URLSearchParams({ view: p.tab });
  if (p.tab === 'custom') {
    if (!p.from || !p.to) return null;
    q.set('from', p.from);
    q.set('to', p.to);
  } else if (p.date) q.set('date', p.date);
  q.set('tz', tz);
  return q.toString();
}

// ---------- Days and periods (calendar days, no zone) ----------

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (day: string, n: number) =>
  iso(utc(day) + n * 86_400_000);
/** 0 Monday … 6 Sunday. */
export const weekdayOf = (day: string) =>
  (new Date(utc(day)).getUTCDay() + 6) % 7;

type NavTab = 'day' | 'week' | 'month';

/** The first and last day of the period holding `day`. */
export function periodDays(tab: NavTab, day: string): [string, string] {
  if (tab === 'day') return [day, day];
  if (tab === 'week') {
    const start = addDays(day, -weekdayOf(day));
    return [start, addDays(start, 6)];
  }
  const start = `${day.slice(0, 8)}01`;
  const d = new Date(utc(start));
  d.setUTCMonth(d.getUTCMonth() + 1);
  return [start, addDays(iso(d.getTime()), -1)];
}

/** A day in the period after (1) or before (-1) the one holding `day`. */
export function shiftPeriod(tab: NavTab, day: string, by: 1 | -1): string {
  const [first, last] = periodDays(tab, day);
  return by === 1 ? addDays(last, 1) : periodDays(tab, addDays(first, -1))[0];
}

/** `24 November 2026`, `23 – 29 Nov 2026`, `November 2026`. */
export function periodLabel(
  tab: CallReportTab,
  first: string,
  last: string,
  locale: string
): string {
  const fmt = (o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...o });
  if (tab === 'month')
    return fmt({ month: 'long', year: 'numeric' }).format(utc(first));
  if (first === last)
    return fmt({
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(utc(first));
  return fmt({ day: 'numeric', month: 'short', year: 'numeric' }).formatRange(
    utc(first),
    utc(last)
  );
}

/** The instants [from, to) of some whole local days, or one hour of one. */
export function slotInstants(
  first: string,
  last: string,
  hour: number | null,
  timeZone: string
): { from: string; to: string } {
  const at = (day: string) => {
    const [y, m, d] = day.split('-').map(Number);
    return zonedMidnight(y, m, d, timeZone).getTime();
  };
  const start = at(first);
  if (hour === null)
    return {
      from: new Date(start).toISOString(),
      to: new Date(at(addDays(last, 1))).toISOString(),
    };
  return {
    from: new Date(start + hour * 3_600_000).toISOString(),
    to: new Date(start + (hour + 1) * 3_600_000).toISOString(),
  };
}

/**
 * Only the newest question's answer counts: `start()` gives a check
 * which turns false as soon as a later question starts.
 */
export function latestGate() {
  let current = 0;
  return {
    start() {
      const mine = ++current;
      return () => mine === current;
    },
  };
}
