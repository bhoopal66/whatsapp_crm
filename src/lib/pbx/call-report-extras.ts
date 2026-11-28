// The Call report's slot sheet, boards, trend and team bars (module 015,
// /calls/report): what they show, and how the sheet reads its calls.
// Pure and safe for the browser.

import type { CallMatrix, CallMatrixPerson } from '@/lib/pbx/call-matrix';
import {
  hourClock,
  latestGate,
  NO_TEAM,
  type CallMetric,
} from '@/lib/pbx/call-matrix-params';
import {
  metricValue,
  perPerson,
  type CallBoards,
  type MatrixRow,
} from '@/lib/pbx/call-matrix-view';
import type { TimelineCall } from '@/lib/pbx/timeline';

export const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** The hour (0–23) on the clock of `timeZone` at `iso`. */
export const localHour = (iso: string, timeZone: string) =>
  hourClock(timeZone)(Date.parse(iso));

// ---------- The slot's calls ----------

/** A row of GET /api/pbx/calls, as far as the sheet reads it. */
export interface SlotCall extends TimelineCall {
  remoteNumber: string | null;
  contactId: string | null;
  contactName: string | null;
}
export interface CallCursor {
  startedAt: string;
  id: string;
}
export interface CallPage {
  calls: SlotCall[];
  truncated: boolean;
}
interface SlotQuestion {
  userIds: string[];
  from: string;
  to: string;
  windows?: { from: string; to: string }[];
  hours?: number[];
  self: boolean;
}

/** A read stops once it has this many calls … */
export const SLOT_WANT = 50;
/** … or has gone through this many pages (a filtered slot). */
export const SLOT_MAX_PAGES = 10;
const PAGE = 100;
const FILTERED_PAGE = 200;
// The route takes 200 ids, but nginx's request line only about 8 kB.
const URL_IDS = 100;

const tooMany = (s: SlotQuestion) => !s.self && s.userIds.length > URL_IDS;

/** Newest first, as the calls are listed. */
const slotWindows = (s: SlotQuestion) =>
  s.windows ? [...s.windows].reverse() : [{ from: s.from, to: s.to }];

/** The slot's calls newest first, after `cursor`; null: nobody to list. */
export function slotQuery(
  s: SlotQuestion,
  cursor: CallCursor | null = null,
  window: { from: string; to: string } = s
): string | null {
  if (s.userIds.length === 0) return null;
  const q = new URLSearchParams({ scope: s.self ? 'mine' : 'all' });
  if (s.self || s.userIds.length === 1) q.set('userId', s.userIds[0]);
  else if (!tooMany(s)) q.set('userIds', s.userIds.join(','));
  q.set('direction', 'external');
  q.set('from', window.from);
  q.set('to', window.to);
  q.set('limit', String(tooMany(s) ? FILTERED_PAGE : PAGE));
  if (cursor) {
    q.set('before', cursor.startedAt);
    q.set('beforeId', cursor.id);
  }
  return q.toString();
}

/** What the route cannot ask for: very many people. */
export function slotKeeps(s: SlotQuestion) {
  const people = tooMany(s) ? new Set(s.userIds) : null;
  return (c: SlotCall) => !people || (!!c.userId && people.has(c.userId));
}

/** Where a read goes on: in which window, after which call of it. */
export interface SlotPosition {
  window: number;
  after: CallCursor | null;
}

export interface SlotRead {
  calls: SlotCall[];
  /** Where the next read goes on; null at the end. */
  next: SlotPosition | null;
  /** Stopped at SLOT_MAX_PAGES: older calls were not looked at. */
  cut: boolean;
}

/** Null when a later question was asked meanwhile. */
export async function readSlotCalls(
  s: SlotQuestion,
  after: SlotPosition | null,
  fetchPage: (query: string) => Promise<CallPage>,
  isCurrent: () => boolean
): Promise<SlotRead | null> {
  const done: SlotRead = { calls: [], next: null, cut: false };
  const windows = slotWindows(s);
  if (s.userIds.length === 0 || windows.length === 0) return done;
  const keep = slotKeeps(s);
  const calls: SlotCall[] = [];
  const ask = (window: number, cursor: CallCursor | null) =>
    fetchPage(slotQuery(s, cursor, windows[window])!);
  const behind = (window: number, page: CallPage): SlotPosition | null => {
    const last = page.calls.at(-1);
    if (page.truncated && last)
      return { window, after: { startedAt: last.startedAt, id: last.id } };
    return window + 1 < windows.length
      ? { window: window + 1, after: null }
      : null;
  };
  // An hour of each day: one short question a day, asked at once.
  if (!after && windows.length > 1) {
    const pages = await Promise.all(windows.map((_, w) => ask(w, null)));
    if (!isCurrent()) return null;
    for (const [w, page] of pages.entries()) {
      calls.push(...page.calls.filter(keep));
      if (page.truncated && page.calls.length > 0)
        return { calls, next: behind(w, page), cut: false };
    }
    return { ...done, calls };
  }
  let next: SlotPosition | null = after ?? { window: 0, after: null };
  for (let page = 1; next; page++) {
    const { window, after: cursor }: SlotPosition = next;
    const got = await ask(window, cursor);
    if (!isCurrent()) return null;
    calls.push(...got.calls.filter(keep));
    next = behind(window, got);
    if (next && calls.length >= SLOT_WANT) return { calls, next, cut: false };
    if (next && page >= SLOT_MAX_PAGES) return { calls, next, cut: true };
  }
  return { ...done, calls };
}

export interface SlotList extends SlotRead {
  status: 'loading' | 'ready' | 'failed';
}
export const EMPTY_SLOT_LIST: SlotList = {
  status: 'loading',
  calls: [],
  next: null,
  cut: false,
};

/** The sheet's list: only the newest question's answer reaches `show`. */
export function slotLoader(
  fetchPage: (query: string) => Promise<CallPage>,
  show: (list: SlotList) => void
) {
  const gate = latestGate();
  const load = async (s: SlotQuestion, had: SlotRead = EMPTY_SLOT_LIST) => {
    const isCurrent = gate.start();
    show({ ...had, status: 'loading' });
    try {
      const got = await readSlotCalls(s, had.next, fetchPage, isCurrent);
      if (!got) return;
      const seen = new Set(had.calls.map((c) => c.id));
      show({
        ...got,
        calls: [...had.calls, ...got.calls.filter((c) => !seen.has(c.id))],
        status: 'ready',
      });
    } catch {
      if (isCurrent()) show({ ...had, status: 'failed' });
    }
  };
  return { load, close: () => void gate.start() };
}

// ---------- The 24 hours ----------

export interface HourBar {
  hour: number;
  calls: number;
  talkSeconds: number;
}
const emptyHours = (): HourBar[] =>
  Array.from({ length: 24 }, (_, hour) => ({ hour, calls: 0, talkSeconds: 0 }));

/** From the matrix' own cells; null when they are days. */
export function hourBars(m: CallMatrix, userIds: string[]): HourBar[] | null {
  if (m.range.bucket !== 'hour') return null;
  const keep = new Set(userIds);
  const out = emptyHours();
  for (const c of m.cells)
    if (c.p >= 0 && c.h !== null && keep.has(m.people[c.p].userId)) {
      out[c.h].calls += c.made + c.inbound;
      out[c.h].talkSeconds += c.talkSeconds;
    }
  return out;
}

/** From /api/pbx/calls/stats' weekday × hour cells. */
export function statsHourBars(
  byHour: { hour: number; calls: number; talkSeconds: number }[]
): HourBar[] {
  const out = emptyHours();
  for (const c of byHour)
    if (out[c.hour]) {
      out[c.hour].calls += c.calls;
      out[c.hour].talkSeconds += c.talkSeconds;
    }
  return out;
}

/** The hours the slot is about; none for whole days. */
export function slotHours(s: SlotQuestion, timeZone: string): number[] {
  if (s.hours) return s.hours;
  return Date.parse(s.to) - Date.parse(s.from) <= 3_600_000
    ? [localHour(s.from, timeZone)]
    : [];
}

// ---------- The boards ----------

export interface BoardRow {
  person: CallMatrixPerson;
  team: string | null;
  value: number;
  /** Of the first's, 0–1. */
  share: number;
}
export interface AttentionRow {
  person: CallMatrixPerson;
  team: string | null;
  reason: 'none' | 'incomingOnly' | 'low';
}

export function boardRows(b: CallBoards, m: CallMatrix) {
  const teams = new Map(m.teams.map((t) => [t.id, t.name]));
  const team = (p: CallMatrixPerson) =>
    (p.teamId && teams.get(p.teamId)) || null;
  const rows = (
    people: CallMatrixPerson[],
    of: (p: CallMatrixPerson) => number
  ): BoardRow[] =>
    people.map((p) => ({
      person: p,
      team: team(p),
      value: of(p),
      share: of(people[0]) > 0 ? of(p) / of(people[0]) : 0,
    }));
  return {
    made: rows(b.made, (p) => p.figures.made),
    talk: rows(b.talk, (p) => p.figures.talkSeconds),
    attention: b.attention.map((p): AttentionRow => {
      const f = p.figures;
      return {
        person: p,
        team: team(p),
        reason: f.made > 0 ? 'low' : f.inbound > 0 ? 'incomingOnly' : 'none',
      };
    }),
  };
}

// ---------- The trend ----------

export interface CallTrendPoint {
  /** YYYY-MM-DD, or an hour (`09:00`) of a single day. */
  key: string;
  made: number;
  answered: number;
  missed: number;
  talkMinutes: number;
}

/** A point a day; a point an hour for one day with hour cells. */
export function trendPoints(
  m: CallMatrix,
  indexes: number[],
  hours: number[]
): CallTrendPoint[] {
  const byHour = m.range.days.length === 1 && m.range.bucket === 'hour';
  const keep = new Set(indexes);
  const out = (byHour ? hours.map(hourLabel) : m.range.days).map((key) => ({
    key,
    made: 0,
    answered: 0,
    missed: 0,
    talk: 0,
  }));
  for (const c of m.cells) {
    const at = out[byHour ? hours.indexOf(c.h ?? -1) : c.d];
    if (!at || !keep.has(c.p)) continue;
    at.made += c.made;
    at.answered += c.answered;
    at.missed += c.missed;
    at.talk += c.talkSeconds;
  }
  return out.map(({ talk, ...p }) => ({
    ...p,
    talkMinutes: Math.round(talk / 60),
  }));
}

// ---------- The teams ----------

export interface TeamBar {
  /** A team id or NO_TEAM, as `?team=` takes it. */
  id: string;
  name: string | null;
  total: number;
  perPerson: number | null;
  members: number;
  active: number;
  share: number;
}

/** The biggest first; `share` of the biggest. */
export function teamBars(rows: MatrixRow[], metric: CallMetric): TeamBar[] {
  const totals = rows.map((r) => metricValue(r.figures, metric));
  const top = Math.max(0, ...totals);
  return rows
    .map((r, i) => ({
      id: r.team?.id ?? NO_TEAM,
      name: r.team?.name ?? null,
      total: totals[i],
      perPerson: perPerson(r, metric),
      members: r.members,
      active: r.active,
      share: top > 0 ? totals[i] / top : 0,
    }))
    .sort((a, b) => b.total - a.total);
}
