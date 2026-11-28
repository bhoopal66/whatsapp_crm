// What the Call report's screen shows of a CallMatrix (module 015,
// /calls/report): columns, rows, totals, sorting, heat, KPIs, boards
// and CSV. Pure and safe for the browser; types in ./call-matrix.

import type { CsvCell } from '@/lib/csv/build';
import {
  EMPTY_FIGURES,
  type CallMatrix,
  type CallMatrixFigures,
  type CallMatrixPerson,
  type CallMatrixTeam,
} from '@/lib/pbx/call-matrix';
import {
  NO_TEAM,
  weekdayOf,
  type CallMetric,
  type CallReportParams,
  type CallSort,
} from '@/lib/pbx/call-matrix-params';

export interface CellCounts {
  made: number;
  connected: number;
  inbound: number;
  answered: number;
  missed: number;
  talkSeconds: number;
}
const COUNT_KEYS = [
  'made',
  'connected',
  'inbound',
  'answered',
  'missed',
  'talkSeconds',
] as const;
const emptyCounts = (): CellCounts => ({
  made: 0,
  connected: 0,
  inbound: 0,
  answered: 0,
  missed: 0,
  talkSeconds: 0,
});
const addCounts = (a: CellCounts, b: CellCounts) => {
  for (const k of COUNT_KEYS) a[k] += b[k];
};

/** Talk in seconds, every other metric a number of calls. */
export function metricValue(c: CellCounts, m: CallMetric): number {
  if (m === 'talk') return c.talkSeconds;
  return m === 'all' ? c.made + c.inbound : c[m];
}
export const hasCalls = (c: CellCounts) =>
  c.made + c.inbound > 0 || c.talkSeconds > 0;

/** The count on a cell's first line: calls made unless a count is picked. */
export const countMetric = (m: CallMetric): Exclude<CallMetric, 'talk'> =>
  m === 'talk' ? 'made' : m;

/** "24m", "1h 05m", "<1m". */
export function formatMinutes(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m === 0) return seconds > 0 ? '<1m' : '0m';
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
export const formatMetric = (
  value: number,
  m: CallMetric,
  nf: (n: number) => string
) => (m === 'talk' ? formatMinutes(value) : nf(value));

/** Change as a ratio (0.25 is 25% more); null with nothing to compare. */
export const changeRatio = (now: number, before: number): number | null =>
  before > 0 ? (now - before) / before : null;

// ---------- Columns ----------

export interface MatrixColumn {
  key: string;
  kind: 'hour' | 'day' | 'week';
  hour: number | null;
  /** Indexes into range.days. */
  days: number[];
  /** Not begun yet: empty is not "no calls". */
  future: boolean;
}

const WORK_FIRST = 8;
const WORK_LAST = 19; // the hour ending at 20:00

/** 8–20, stretched to any hour with calls; or all 24. */
export function shownHours(m: CallMatrix, hours: 'work' | 'all'): number[] {
  let [first, last] = hours === 'all' ? [0, 23] : [WORK_FIRST, WORK_LAST];
  for (const c of m.cells)
    if (c.h !== null && hasCalls(c)) {
      first = Math.min(first, c.h);
      last = Math.max(last, c.h);
    }
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/** Runs of days, Monday to Sunday, cut at the ends of the range. */
function weekColumns(m: CallMatrix): MatrixColumn[] {
  const out: MatrixColumn[] = [];
  m.range.days.forEach((day, i) => {
    if (i === 0 || weekdayOf(day) === 0)
      out.push({
        key: `w${out.length + 1}`,
        kind: 'week',
        hour: null,
        days: [],
        future: day > m.range.today,
      });
    out[out.length - 1].days.push(i);
  });
  return out;
}

export function matrixColumns(
  m: CallMatrix,
  p: Pick<CallReportParams, 'by' | 'hours'>,
  /** The hour it is now in the zone (marks later hours of today). */
  nowHour: number | null = null
): MatrixColumn[] {
  const { view, days, today } = m.range;
  const byHour = view === 'day' || (view === 'week' && p.by === 'hour');
  if (byHour)
    return shownHours(m, p.hours).map((hour) => ({
      key: `h${hour}`,
      kind: 'hour',
      hour,
      days: days.map((_, i) => i),
      future:
        days[0] > today ||
        (days.length === 1 &&
          days[0] === today &&
          nowHour !== null &&
          hour > nowHour),
    }));
  if ((view === 'month' && p.by === 'week') || days.length > 31)
    return weekColumns(m);
  return days.map((day, i) => ({
    key: `d${day}`,
    kind: 'day',
    hour: null,
    days: [i],
    future: day > today,
  }));
}

// ---------- Rows ----------

export interface MatrixRow {
  key: string;
  kind: 'person' | 'team' | 'unassigned' | 'total';
  person: CallMatrixPerson | null;
  /** The row's team; null for No team. */
  team: CallMatrixTeam | null;
  people: CallMatrixPerson[];
  figures: CallMatrixFigures;
  previous: CallMatrixFigures;
  cells: CellCounts[];
  /** People still here, and those who left but called in the period. */
  members: number;
  /** People with a call in the period. */
  active: number;
  /** Days with a call. */
  activeDays: number;
}

export interface MatrixGroup {
  key: string;
  team: CallMatrixTeam | null;
  /** The team's totals over the people shown. */
  subtotal: MatrixRow;
  rows: MatrixRow[];
}

export function sumFigures(list: CallMatrixFigures[]): CallMatrixFigures {
  const out = { ...EMPTY_FIGURES };
  for (const f of list) {
    for (const k of COUNT_KEYS) out[k] += f[k];
    out.talkCalls += f.talkCalls;
    out.uniqueNumbers += f.uniqueNumbers;
    out.longestSeconds = Math.max(out.longestSeconds, f.longestSeconds);
    if (f.firstAt && (!out.firstAt || f.firstAt < out.firstAt))
      out.firstAt = f.firstAt;
    if (f.lastAt && (!out.lastAt || f.lastAt > out.lastAt))
      out.lastAt = f.lastAt;
  }
  return out;
}

const isActive = (p: CallMatrixPerson) => hasCalls(p.figures);

/** Still here, or called in the period: who the figures are of. */
export const isCounted = (p: CallMatrixPerson) => !p.left || isActive(p);

/** Each person's counts per column, and the days they called on. */
function tally(m: CallMatrix, columns: MatrixColumn[]) {
  const byDay = new Map<number, number[]>();
  const byHour = new Map<number, number>();
  columns.forEach((c, i) => {
    if (c.kind === 'hour') byHour.set(c.hour!, i);
    else for (const d of c.days) byDay.set(d, [...(byDay.get(d) ?? []), i]);
  });
  const cells = new Map<number, CellCounts[]>();
  const days = new Map<number, Set<number>>();
  for (const c of m.cells) {
    if (!cells.has(c.p)) {
      cells.set(c.p, columns.map(emptyCounts));
      days.set(c.p, new Set());
    }
    // A call over midnight talks on a day it was not made on.
    if (c.made + c.inbound > 0) days.get(c.p)!.add(c.d);
    const at =
      byHour.size > 0
        ? c.h !== null && byHour.has(c.h)
          ? [byHour.get(c.h)!]
          : []
        : (byDay.get(c.d) ?? []);
    for (const i of at) addCounts(cells.get(c.p)![i], c);
  }
  return {
    of(indexes: number[]) {
      const sum = columns.map(emptyCounts);
      const active = new Set<number>();
      for (const p of indexes) {
        cells.get(p)?.forEach((c, i) => addCounts(sum[i], c));
        days.get(p)?.forEach((d) => active.add(d));
      }
      return { cells: sum, activeDays: active.size };
    },
  };
}

/** What a column sorts by; null sorts last either way. */
export function sortValue(
  row: MatrixRow,
  key: string,
  metric: CallMetric,
  columns: MatrixColumn[]
): number | string | null {
  const f = row.figures;
  switch (key) {
    case 'name':
      return (
        (row.kind === 'person' ? row.person?.name : row.team?.name) ?? null
      );
    case 'rate':
      return f.made > 0 ? f.connected / f.made : null;
    case 'first':
      return f.firstAt;
    case 'last':
      return f.lastAt;
    case 'average':
      return perDay(row, metric);
    case 'delta':
      return changeRatio(
        metricValue(f, metric),
        metricValue(row.previous, metric)
      );
    case 'members':
      return row.members;
    case 'active':
      return row.active;
    case 'perPerson':
      return perPerson(row, metric);
  }
  const col = columns.findIndex((c) => c.key === key);
  if (col >= 0) return metricValue(row.cells[col], metric);
  return /^[hdw]\d/.test(key) ? null : metricValue(f, key as CallMetric);
}

/** The metric per day with calls; null without one. */
export const perDay = (row: MatrixRow, m: CallMetric) =>
  row.activeDays > 0 ? metricValue(row.figures, m) / row.activeDays : null;
/** The metric per member; null without any. */
export const perPerson = (row: MatrixRow, m: CallMetric) =>
  row.members > 0 ? metricValue(row.figures, m) / row.members : null;

export function sortRows(
  rows: MatrixRow[],
  sort: CallSort | null,
  metric: CallMetric,
  columns: MatrixColumn[]
): MatrixRow[] {
  const { key, dir } = sort ?? { key: metric, dir: 'desc' as const };
  const sign = dir === 'desc' ? -1 : 1;
  return rows
    .map((row, i) => ({ row, i, v: sortValue(row, key, metric, columns) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null)
        return a.v === b.v ? a.i - b.i : a.v === null ? 1 : -1;
      const by =
        typeof a.v === 'string' && typeof b.v === 'string'
          ? a.v.localeCompare(b.v)
          : a.v < b.v
            ? -1
            : a.v > b.v
              ? 1
              : 0;
      return by ? by * sign : a.i - b.i;
    })
    .map((x) => x.row);
}

export interface MatrixView {
  columns: MatrixColumn[];
  /** Two figures a cell (calls and minutes), or the metric only. */
  cellMode: 'pair' | 'single';
  /** People by team: one group without a header when there is one only. */
  groups: MatrixGroup[];
  unassigned: MatrixRow | null;
  total: MatrixRow;
  /** People left out because they had no calls. */
  hidden: number;
  /** Indexes into matrix.people of everyone the filters keep; -1 too. */
  indexes: number[];
  people: CallMatrixPerson[];
  heatTop: number;
  teamHeatTop: number;
}

const digits = (s: string) => s.replace(/\D/g, '');

export function matrixView(
  m: CallMatrix,
  p: Pick<
    CallReportParams,
    'by' | 'hours' | 'team' | 'q' | 'metric' | 'rows' | 'sort'
  >,
  opts: { hideEmpty?: boolean; nowHour?: number | null } = {}
): MatrixView {
  const columns = matrixColumns(m, p, opts.nowHour ?? null);
  const sums = tally(m, columns);
  const teams = new Map(m.teams.map((t) => [t.id, t]));
  const teamOf = (x: CallMatrixPerson) =>
    (x.teamId && teams.get(x.teamId)) || null;

  const q = p.q.trim().toLowerCase();
  const matches = (x: CallMatrixPerson) =>
    (x.name ?? '').toLowerCase().includes(q) ||
    (!!x.extension && !!digits(q) && x.extension.includes(digits(q)));
  // In the teams' table a match keeps the whole team: its sums stay its own.
  const keptTeams = new Set<string | null>();
  if (q && p.rows === 'teams')
    for (const x of m.people) {
      const t = teamOf(x);
      if (
        matches(x) ||
        t?.name.toLowerCase().includes(q) ||
        t?.leaderName?.toLowerCase().includes(q)
      )
        keptTeams.add(t?.id ?? null);
    }
  const kept: number[] = [];
  m.people.forEach((x, i) => {
    const t = teamOf(x);
    if (p.team === NO_TEAM ? t : p.team && t?.id !== p.team) return;
    if (q && !(p.rows === 'teams' ? keptTeams.has(t?.id ?? null) : matches(x)))
      return;
    kept.push(i);
  });
  const build = (
    key: string,
    kind: MatrixRow['kind'],
    team: CallMatrixTeam | null,
    indexes: number[]
  ): MatrixRow => {
    const people = indexes.filter((i) => i >= 0).map((i) => m.people[i]);
    const extra = indexes.includes(-1) && m.unassigned ? [m.unassigned] : [];
    const all = [...people, ...extra];
    return {
      key,
      kind,
      person: kind === 'person' ? people[0] : null,
      team,
      people,
      figures: sumFigures(all.map((x) => x.figures)),
      previous: sumFigures(all.map((x) => x.previous)),
      ...sums.of(indexes),
      members: people.filter(isCounted).length,
      active: people.filter(isActive).length,
    };
  };

  const shown = opts.hideEmpty
    ? kept.filter((i) => isActive(m.people[i]))
    : kept;
  const byTeam = new Map<string | null, number[]>();
  for (const i of p.rows === 'teams' ? kept : shown) {
    const id = teamOf(m.people[i])?.id ?? null;
    byTeam.set(id, [...(byTeam.get(id) ?? []), i]);
  }
  const groups: MatrixGroup[] = [...m.teams.map((t) => t.id), null].flatMap(
    (id) => {
      const indexes = byTeam.get(id);
      if (!indexes) return [];
      const team = id ? (teams.get(id) ?? null) : null;
      const rows = indexes
        .filter((i) => !opts.hideEmpty || isActive(m.people[i]))
        .map((i) => build(`p${m.people[i].userId}`, 'person', team, [i]));
      return [
        {
          key: `t${id ?? NO_TEAM}`,
          team,
          subtotal: build(`t${id ?? NO_TEAM}`, 'team', team, indexes),
          rows: sortRows(rows, p.sort, p.metric, columns),
        },
      ];
    }
  );
  if (p.rows === 'teams') {
    const order = sortRows(
      groups.map((g) => g.subtotal),
      p.sort,
      p.metric,
      columns
    );
    groups.sort(
      (a, b) => order.indexOf(a.subtotal) - order.indexOf(b.subtotal)
    );
  }
  // Calls filed under nobody belong to the whole workspace only.
  const whole = !p.team && !q && !!m.unassigned;
  const unassigned =
    whole &&
    (hasCalls(m.unassigned!.figures) || hasCalls(m.unassigned!.previous))
      ? build('none', 'unassigned', null, [-1])
      : null;
  const indexes = whole ? [...kept, -1] : kept;
  const values = (rows: MatrixRow[]) =>
    rows.flatMap((r) => r.cells.map((c) => metricValue(c, p.metric)));
  return {
    columns,
    cellMode:
      columns[0]?.kind === 'hour' || m.range.view === 'week'
        ? 'pair'
        : 'single',
    groups,
    unassigned,
    total: build('total', 'total', null, indexes),
    hidden: kept.length - shown.length,
    indexes,
    people: kept.map((i) => m.people[i]),
    heatTop: heatTop(values(groups.flatMap((g) => g.rows))),
    teamHeatTop: heatTop(values(groups.map((g) => g.subtotal))),
  };
}

// ---------- Heat ----------

/**
 * The value that gets the darkest step: the 95th percentile of the cells
 * with any (nearest rank, below), so one outlier does not wash out the
 * rest. Under five cells there is no outlier to speak of: the biggest.
 */
export function heatTop(values: number[]): number {
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  if (v.length === 0) return 0;
  return v.length < 5 ? v[v.length - 1] : v[Math.floor(0.95 * (v.length - 1))];
}

export type HeatStep = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export function heatStep(value: number, top: number): HeatStep {
  if (value <= 0 || top <= 0) return 0;
  return Math.min(6, Math.max(1, Math.ceil((value / top) * 6))) as HeatStep;
}

/** Weekday (0 Monday) × hour sums of the people shown (week view). */
export function weekdayHourGrid(
  m: CallMatrix,
  indexes: number[],
  hours: number[]
): CellCounts[][] {
  const keep = new Set(indexes);
  const grid = Array.from({ length: 7 }, () => hours.map(emptyCounts));
  for (const c of m.cells) {
    const h = c.h === null ? -1 : hours.indexOf(c.h);
    if (h >= 0 && keep.has(c.p))
      addCounts(grid[weekdayOf(m.range.days[c.d])][h], c);
  }
  return grid;
}

export interface TrendPoint {
  day: string;
  made: number;
  inbound: number;
  talkMinutes: number;
}
export function dailyTrend(m: CallMatrix, indexes: number[]): TrendPoint[] {
  const keep = new Set(indexes);
  const out = m.range.days.map(emptyCounts);
  for (const c of m.cells) if (keep.has(c.p)) addCounts(out[c.d], c);
  return out.map((c, i) => ({
    day: m.range.days[i],
    made: c.made,
    inbound: c.inbound,
    talkMinutes: Math.round(c.talkSeconds / 60),
  }));
}

// ---------- KPIs and boards ----------

export const CALL_KPIS = [
  'made',
  'rate',
  'talk',
  'average',
  'answered',
  'missed',
  'active',
] as const;
export type CallKpi = (typeof CALL_KPIS)[number];
export interface KpiFigure {
  value: number | null;
  previous: number | null;
}

export function callKpis(v: MatrixView): Record<CallKpi, KpiFigure> {
  const { figures: f, previous: b } = v.total;
  const pair = (of: (x: CallMatrixFigures) => number | null): KpiFigure => ({
    value: of(f),
    previous: of(b),
  });
  return {
    made: pair((x) => x.made),
    rate: pair((x) => (x.made > 0 ? x.connected / x.made : null)),
    talk: pair((x) => x.talkSeconds),
    average: pair((x) =>
      x.talkCalls > 0 ? x.talkSeconds / x.talkCalls : null
    ),
    answered: pair((x) => x.answered),
    missed: pair((x) => x.missed),
    active: {
      value: v.people.filter(isActive).length,
      previous: v.people.filter((x) => hasCalls(x.previous)).length,
    },
  };
}

export interface CallBoards {
  made: CallMatrixPerson[];
  talk: CallMatrixPerson[];
  attention: CallMatrixPerson[];
}

const BOARD = 5;

/** Nobody to compare with in one's own report: null. */
export function callBoards(m: CallMatrix, v: MatrixView): CallBoards | null {
  if (m.scope === 'self') return null;
  const top = (of: (f: CallMatrixFigures) => number) =>
    v.people
      .filter((x) => of(x.figures) > 0)
      .sort((a, b) => of(b.figures) - of(a.figures))
      .slice(0, BOARD);
  const made = v.people
    .map((x) => x.figures.made)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const mid = made.length >> 1;
  const median = made.length
    ? made.length % 2
      ? made[mid]
      : (made[mid - 1] + made[mid]) / 2
    : 0;
  return {
    made: top((f) => f.made),
    talk: top((f) => f.talkSeconds),
    // A day nobody called on is nobody's fault, and while it runs a few
    // early calls are not a measure; a person without an extension, or
    // who left, cannot call.
    attention:
      median >= (m.range.running ? 4 : 1)
        ? v.people
            .filter(
              (x) =>
                !x.left &&
                !!x.extension &&
                (!isActive(x) || x.figures.made < median / 4)
            )
            .sort((a, b) => a.figures.made - b.figures.made)
        : [],
  };
}

// ---------- CSV ----------

export interface MatrixCsvLabels {
  name: string;
  extension: string;
  team: string;
  noTeam: string;
  unnamed: string;
  unassigned: string;
  total: string;
  calls: string;
  talkMinutes: string;
  rate: string;
  first: string;
  last: string;
  members: string;
  active: string;
  metric: string;
  column: (c: MatrixColumn) => string;
  time: (iso: string) => string;
}

const minutes = (seconds: number) => Math.round(seconds / 6) / 10;

/** What the table shows, for `buildCsv` (minutes as numbers). */
export function matrixCsv(
  v: MatrixView,
  p: Pick<CallReportParams, 'metric' | 'rows'>,
  L: MatrixCsvLabels
): { header: string[]; rows: CsvCell[][] } {
  const pair = v.cellMode === 'pair';
  const teams = p.rows === 'teams';
  const shown = (c: CellCounts) =>
    p.metric === 'talk' ? minutes(c.talkSeconds) : metricValue(c, p.metric);
  const line = (r: MatrixRow): CsvCell[] => [
    r.kind === 'total'
      ? L.total
      : r.kind === 'unassigned'
        ? L.unassigned
        : r.kind === 'team'
          ? (r.team?.name ?? L.noTeam)
          : (r.person?.name ?? L.unnamed),
    ...(teams
      ? [r.members, r.active]
      : [
          r.person?.extension ?? null,
          r.kind === 'person' ? (r.team?.name ?? L.noTeam) : null,
        ]),
    ...r.cells.flatMap((c) =>
      pair
        ? [metricValue(c, countMetric(p.metric)), minutes(c.talkSeconds)]
        : [shown(c)]
    ),
    r.figures.made,
    minutes(r.figures.talkSeconds),
    r.figures.made > 0
      ? Math.round((r.figures.connected / r.figures.made) * 100)
      : null,
    r.figures.firstAt ? L.time(r.figures.firstAt) : null,
    r.figures.lastAt ? L.time(r.figures.lastAt) : null,
  ];
  return {
    header: [
      L.name,
      ...(teams ? [L.members, L.active] : [L.extension, L.team]),
      ...v.columns.flatMap((c) =>
        pair
          ? [`${L.column(c)} ${L.metric}`, `${L.column(c)} ${L.talkMinutes}`]
          : [L.column(c)]
      ),
      L.calls,
      L.talkMinutes,
      L.rate,
      L.first,
      L.last,
    ],
    rows: [
      ...v.groups.flatMap((g) => (teams ? [g.subtotal] : g.rows)),
      ...(v.unassigned ? [v.unassigned] : []),
      v.total,
    ].map(line),
  };
}
