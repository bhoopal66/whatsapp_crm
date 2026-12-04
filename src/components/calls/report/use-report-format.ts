'use client';

import { useMemo } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import type { CallMatrixRange } from '@/lib/pbx/call-matrix';
import { periodLabel, type CallMetric } from '@/lib/pbx/call-matrix-params';
import {
  formatMetric,
  formatMinutes,
  hasCalls,
  type CellCounts,
  type MatrixColumn,
  type MatrixRow,
} from '@/lib/pbx/call-matrix-view';

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);
const pad = (n: number) => String(n).padStart(2, '0');

/** How the report writes names, columns, times and figures. */
export function useReportFormat(range: CallMatrixRange) {
  const t = useTranslations('CallReports');
  const locale = useLocale();
  return useMemo(() => {
    const nf = new Intl.NumberFormat(locale);
    const nf1 = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    const day = (o: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...o });
    const weekday = day({ weekday: 'short' });
    const number = day({ day: 'numeric' });
    const short = day({ day: 'numeric', month: 'short' });
    const long = day({ weekday: 'long', day: 'numeric', month: 'long' });
    const clock = new Intl.DateTimeFormat(locale, {
      timeZone: range.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const first = (c: MatrixColumn) => utc(range.days[c.days[0]]);
    const last = (c: MatrixColumn) =>
      utc(range.days[c.days[c.days.length - 1]]);
    const time = (iso: string | null) =>
      iso ? clock.format(new Date(iso)) : '—';
    // Minutes after midnight are already local: formatted as UTC's.
    const plainClock = new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const rowName = (r: MatrixRow) =>
      r.kind === 'total'
        ? t('table.total')
        : r.kind === 'unassigned'
          ? t('table.unassigned')
          : r.kind === 'team'
            ? (r.team?.name ?? t('table.noTeam'))
            : (r.person?.name ?? t('table.unnamed'));
    /** A column's two header lines. */
    const columnShort = (c: MatrixColumn): [string, string] =>
      c.kind === 'hour'
        ? ['', pad(c.hour!)]
        : c.kind === 'day'
          ? [weekday.format(first(c)), number.format(first(c))]
          : [
              t('table.week', { n: Number(c.key.slice(1)) }),
              short.formatRange(first(c), last(c)),
            ];
    const columnLong = (c: MatrixColumn) =>
      c.kind === 'hour'
        ? `${pad(c.hour!)}:00–${pad(c.hour! + 1)}:00`
        : c.kind === 'day'
          ? long.format(first(c))
          : short.formatRange(first(c), last(c));
    return {
      nf: (n: number) => nf.format(n),
      time,
      /** Minutes after local midnight as a clock time. */
      clock: (minutes: number | null) =>
        minutes === null
          ? '—'
          : plainClock.format(
              Date.UTC(2000, 0, 1, Math.floor(minutes / 60), minutes % 60)
            ),
      /** A day's two heading lines (weekday, number) and its full name. */
      dayShort: (d: string): [string, string] => [
        weekday.format(utc(d)),
        number.format(utc(d)),
      ],
      dayLong: (d: string) => long.format(utc(d)),
      rowName,
      columnShort,
      columnLong,
      metric: (value: number, m: CallMetric) =>
        formatMetric(value, m, nf.format),
      /** An average, a decimal allowed. */
      average: (value: number, m: CallMetric) =>
        m === 'talk' ? formatMinutes(value) : nf1.format(value),
      cellTitle: (r: MatrixRow, c: MatrixColumn) =>
        t('table.slot', { who: rowName(r), when: columnLong(c) }),
      cellLabel: (r: MatrixRow, c: MatrixColumn, x: CellCounts) =>
        hasCalls(x)
          ? t('table.cell', {
              who: rowName(r),
              when: columnLong(c),
              made: x.made,
              connected: x.connected,
              inbound: x.inbound,
              missed: x.missed,
              talk: formatMinutes(x.talkSeconds),
            })
          : t('table.emptyCell', { who: rowName(r), when: columnLong(c) }),
      period: periodLabel(
        range.view,
        range.days[0],
        range.days[range.days.length - 1],
        locale
      ),
    };
  }, [locale, range, t]);
}
export type ReportFormat = ReturnType<typeof useReportFormat>;
