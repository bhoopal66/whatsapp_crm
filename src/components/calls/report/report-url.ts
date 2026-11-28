// What the Call report's screen does with its URL: which parameters hold
// for this reader, and how a change is written.

import { checkCustomDays, type CustomDaysProblem } from '@/lib/pbx/call-report';
import type { CallMatrix, CallMatrixTeam } from '@/lib/pbx/call-matrix';
import {
  ANALYSIS_KEYS,
  NO_TEAM,
  callReportSearch,
  periodDays,
  readCallReportParams,
  readDay,
  type CallReportParams,
} from '@/lib/pbx/call-matrix-params';
import { keepSort } from './heat-table';

export type ReportChange = Partial<CallReportParams>;

/** What the reader can choose; nothing until the first answer. */
export interface ReportControls {
  /** Other people are in the report: search, hide those without calls. */
  people: boolean;
  /** Employees or Teams. */
  rows: boolean;
  teams: CallMatrixTeam[];
  /** Somebody is in none of the teams. */
  noTeam: boolean;
}

export function reportControls(m: CallMatrix | null): ReportControls {
  if (!m || m.scope === 'self')
    return { people: false, rows: false, teams: [], noTeam: false };
  const ids = new Set(m.teams.map((t) => t.id));
  return {
    people: true,
    rows: m.scope === 'workspace' || m.teams.length > 1,
    teams: m.teams,
    noTeam: m.people.some((x) => !x.teamId || !ids.has(x.teamId)),
  };
}

/** The team select; pointless with one choice only. */
export const showsTeams = (c: ReportControls) =>
  c.teams.length + (c.noTeam ? 1 : 0) > 1;

/**
 * The parameters that hold here. A shared link may carry a team, rows or
 * a search the reader has no control for: they would never get rid of it.
 */
export function effectiveParams(
  p: CallReportParams,
  m: CallMatrix | null
): CallReportParams {
  const c = reportControls(m);
  const by =
    (p.tab === 'week' && p.by === 'hour') ||
    (p.tab === 'month' && p.by === 'week')
      ? p.by
      : 'day';
  if (!m) return { ...p, by };
  const team =
    p.team &&
    showsTeams(c) &&
    (p.team === NO_TEAM ? c.noTeam : c.teams.some((t) => t.id === p.team))
      ? p.team
      : null;
  return {
    ...p,
    by,
    team,
    rows: c.rows ? p.rows : 'people',
    q: c.people ? p.q : '',
  };
}

/** Read by some tabs only; they wait in the URL of the others. */
const KEPT_KEYS = ['date', 'from', 'to', ...ANALYSIS_KEYS];

/** The query string after a change, without `?`. */
export function mergeReportSearch(
  search: string,
  change: ReportChange
): string {
  const now = new URLSearchParams(search);
  // As the tab to come reads them.
  if (change.tab) now.set('tab', change.tab);
  const p = { ...readCallReportParams((k) => now.get(k)), ...change };
  if (change.tab) p.by = 'day';
  // Another period, or other columns: a sort by one of the old says nothing.
  if (
    change.tab ||
    change.by ||
    'date' in change ||
    'from' in change ||
    'to' in change
  )
    p.sort = keepSort(p.sort);
  const next = new URLSearchParams(callReportSearch(p));
  for (const k of KEPT_KEYS) {
    const v = now.get(k);
    if (v && !(k in change) && !next.has(k)) next.set(k, v);
  }
  // Without a tab they would be Analysis' (a link of before the tabs).
  if (!next.has('tab') && ANALYSIS_KEYS.some((k) => next.has(k)))
    next.set('tab', p.tab);
  return next.toString();
}

/**
 * Writes a change into the URL without a request to the server (Next
 * follows replaceState: useSearchParams re-reads). The URL is read now,
 * not when the screen last rendered: of two quick changes the second
 * would undo the first.
 */
export function writeReportParams(change: ReportChange): void {
  const { pathname, search } = window.location;
  const qs = mergeReportSearch(search, change);
  window.history.replaceState(null, '', qs ? `${pathname}?${qs}` : pathname);
}

/** A whole day a date field holds; a year being typed (0202) is none. */
const typedDay = (v: string) => {
  const day = readDay(v);
  return day && day >= '2000' ? day : null;
};

/**
 * What picking `value` stores: undefined nothing (not a day yet, or still
 * to come), null the period holding today.
 */
export function pickedDate(
  tab: 'day' | 'week' | 'month',
  value: string,
  today: string
): string | null | undefined {
  const day = typedDay(value);
  if (!day) return undefined;
  const [first, last] = periodDays(tab, day);
  if (first > today) return undefined;
  return last >= today ? null : day;
}

export const customProblem = (
  from: string,
  to: string
): CustomDaysProblem | null =>
  typedDay(from) && typedDay(to) ? checkCustomDays(from, to) : 'missing';

/** The hour it is at `at` in the zone. */
export const hourIn = (at: number, timeZone: string) =>
  Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(at)
  );
