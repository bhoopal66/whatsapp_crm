// What a click on the Call report opens: whose calls, of which time.

import { slotInstants } from '@/lib/pbx/call-matrix-params';
import type { CallMatrix } from '@/lib/pbx/call-matrix';
import type { MatrixColumn, MatrixRow } from '@/lib/pbx/call-matrix-view';

export interface ReportSlot {
  title: string;
  userIds: string[];
  from: string;
  to: string;
  /** An hour over several days: that hour of each, oldest first. */
  windows?: { from: string; to: string }[];
  /** The local hours it is about (marked in the sheet's bars). */
  hours?: number[];
  self: boolean;
}

/** The calls route takes at most this many people. */
const MAX_PEOPLE = 200;

/** Calls filed under nobody, and the total which holds them, are not a list. */
export const canOpen = (row: MatrixRow) =>
  (row.kind === 'person' || row.kind === 'team') &&
  row.people.length > 0 &&
  row.people.length <= MAX_PEOPLE;

/** A row over the whole period. */
export function rowSlot(
  m: CallMatrix,
  row: MatrixRow,
  title: string
): ReportSlot {
  return {
    title,
    userIds: row.people.map((x) => x.userId),
    from: m.range.from,
    to: m.range.to,
    self: m.scope === 'self',
  };
}

/** One cell; an hour over several days is that hour of each. */
export function cellSlot(
  m: CallMatrix,
  row: MatrixRow,
  c: MatrixColumn,
  title: string
): ReportSlot {
  const { days, timeZone } = m.range;
  const slot = rowSlot(m, row, title);
  if (c.hour !== null && days.length > 1)
    return {
      ...slot,
      hours: [c.hour],
      windows: c.days
        .filter((d) => days[d] <= m.range.today)
        .map((d) => slotInstants(days[d], days[d], c.hour, timeZone))
        .filter((w) => w.from < w.to),
    };
  const first = days[c.days[0]];
  const last = days[c.days[c.days.length - 1]];
  return { ...slot, ...slotInstants(first, last, c.hour, timeZone) };
}
