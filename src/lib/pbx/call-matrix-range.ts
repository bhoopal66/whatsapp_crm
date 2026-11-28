// The call report's period (module 015, GET /api/pbx/calls/matrix): a
// local day, its week (Monday-Sunday), its month, or whole custom days,
// in the account's zone, with the period it is compared with. Pure, and
// safe for the browser.

import type { CallMatrixRange, CallMatrixView } from './call-matrix';
import {
  checkCustomDays,
  localDate,
  parseDay,
  zonedMidnight,
} from './call-report';

const VIEWS: readonly CallMatrixView[] = ['day', 'week', 'month', 'custom'];

export function isCallMatrixView(value: unknown): value is CallMatrixView {
  return (VIEWS as readonly unknown[]).includes(value);
}

/** `date`: a day given that is not a real YYYY-MM-DD. */
export type CallMatrixProblem = 'date' | 'missing' | 'order' | 'span';

export type CallMatrixRangeResult =
  | { ok: true; range: CallMatrixRange }
  | { ok: false; problem: CallMatrixProblem };

const DAY_MS = 86_400_000;
const QUARTER_MS = 15 * 60_000;

/** A calendar day as a day number; the helpers never see a zone. */
const dayNumber = (y: number, m: number, d: number) =>
  Date.UTC(y, m - 1, d) / DAY_MS;

const dayText = (day: number) =>
  new Date(day * DAY_MS).toISOString().slice(0, 10);

function localDay(at: number, timeZone: string): number {
  const { y, m, d } = localDate(new Date(at), timeZone);
  return dayNumber(y, m, d);
}

/**
 * The instant the local day begins. Where clocks go forward at midnight
 * there is no 00:00, and west of UTC `zonedMidnight` then answers 23:00
 * of the day before (America/Santiago, 2026-09-06): step to the first
 * instant that is the day. Clocks change on a quarter of an hour.
 */
export function dayStart(day: number, timeZone: string): Date {
  let at = zonedMidnight(1970, 1, 1 + day, timeZone).getTime();
  while (localDay(at, timeZone) < day) at += QUARTER_MS;
  return new Date(at);
}

/**
 * A real day in the years calls can have: outside them the ISO text
 * grows a sign (year 10000) and Postgres refuses it.
 */
function readDay(value: string): number | null {
  const at = parseDay(value);
  return at && at.y >= 1970 && at.y <= 2999 ? at.day : null;
}

/** The period's first day, the day after its last, and the one before's first. */
function calendarDays(
  view: CallMatrixView,
  now: Date,
  timeZone: string,
  asked: { date?: string | null; from?: string | null; to?: string | null }
):
  | { first: number; end: number; previous: number }
  | { problem: CallMatrixProblem } {
  if (view === 'custom') {
    if (!asked.from || !asked.to) return { problem: 'missing' };
    const first = readDay(asked.from);
    const last = readDay(asked.to);
    if (first === null || last === null) return { problem: 'date' };
    const problem = checkCustomDays(asked.from, asked.to);
    if (problem) return { problem };
    const end = last + 1;
    return { first, end, previous: first - (end - first) };
  }
  const day = asked.date
    ? readDay(asked.date)
    : localDay(now.getTime(), timeZone);
  if (day === null) return { problem: 'date' };
  if (view === 'day') return { first: day, end: day + 1, previous: day - 1 };
  const at = new Date(day * DAY_MS);
  if (view === 'week') {
    const first = day - ((at.getUTCDay() + 6) % 7);
    return { first, end: first + 7, previous: first - 7 };
  }
  const y = at.getUTCFullYear();
  const m = at.getUTCMonth() + 1;
  // Months 0 and 13 are the neighbouring years' (Date.UTC rolls them).
  return {
    first: dayNumber(y, m, 1),
    end: dayNumber(y, m + 1, 1),
    previous: dayNumber(y, m - 1, 1),
  };
}

/**
 * The whole period `view` asks for, its end included when it is still
 * to come (those buckets are empty), and what it is compared with: the
 * day, week or month before, or as many days before. While the period
 * holds `now` the other one is cut as far in as `now` is (like with
 * like, as callReportPreviousRange), never past this one's start.
 */
export function callMatrixRange(
  view: CallMatrixView,
  now: Date,
  timeZone: string,
  asked: {
    date?: string | null;
    from?: string | null;
    to?: string | null;
  } = {}
): CallMatrixRangeResult {
  const days = calendarDays(view, now, timeZone, asked);
  if ('problem' in days) return { ok: false, problem: days.problem };

  const from = dayStart(days.first, timeZone);
  const to = dayStart(days.end, timeZone);
  const previousFrom = dayStart(days.previous, timeZone);
  const running = from <= now && now < to;
  // At least a second: a request on the very millisecond of midnight.
  const elapsed = Math.max(now.getTime() - from.getTime(), 1000);
  const previousTo = running
    ? Math.min(previousFrom.getTime() + elapsed, from.getTime())
    : from.getTime();
  return {
    ok: true,
    range: {
      view,
      from: from.toISOString(),
      to: to.toISOString(),
      timeZone,
      days: Array.from({ length: days.end - days.first }, (_, i) =>
        dayText(days.first + i)
      ),
      bucket: view === 'day' || view === 'week' ? 'hour' : 'day',
      today: dayText(localDay(now.getTime(), timeZone)),
      running,
      previousFrom: previousFrom.toISOString(),
      previousTo: new Date(previousTo).toISOString(),
    },
  };
}
