'use client';

import { useLocale, useTranslations } from 'next-intl';

import type { CallMetric } from '@/lib/pbx/call-matrix-params';
import {
  formatMetric,
  formatMinutes,
  heatStep,
  heatTop,
  metricValue,
  type CellCounts,
} from '@/lib/pbx/call-matrix-view';
import { hourLabel } from '@/lib/pbx/call-report-extras';
import { cn } from '@/lib/utils';

// Spelled out, so Tailwind sees them.
const HEAT = [
  'bg-card',
  'bg-[color-mix(in_oklab,var(--primary)_8%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_16%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_24%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_32%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_41%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_50%,var(--card))]',
];
// 2026-01-05 is a Monday.
const weekday = (i: number, locale: string, width: 'short' | 'long') =>
  new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: width }).format(
    Date.UTC(2026, 0, 5 + i)
  );

/** Monday–Sunday × hours, the figures in the cells. */
export function WeekdayHourGrid({
  grid,
  hours,
  metric,
}: {
  /** weekdayHourGrid(matrix, indexes, hours). */
  grid: CellCounts[][];
  hours: number[];
  metric: CallMetric;
}) {
  const t = useTranslations('CallReportExtras.grid');
  const locale = useLocale();
  const n = new Intl.NumberFormat(locale);
  const top = heatTop(grid.flat().map((c) => metricValue(c, metric)));
  const value = (v: number) => formatMetric(v, metric, n.format);
  return (
    <section className="border-border bg-card rounded-xl border p-4">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">{t('title')}</h2>
          <p className="text-muted-foreground text-xs">{t('hint')}</p>
        </div>
        <div className="text-muted-foreground flex items-center gap-1 text-xs">
          {t('less')}
          {HEAT.slice(1).map((c) => (
            <span key={c} aria-hidden className={cn('size-3 rounded-xs', c)} />
          ))}
          {t('more')}
        </div>
      </div>
      <div
        className="overflow-x-auto"
        tabIndex={0}
        role="group"
        aria-label={t('title')}
      >
        <table className="w-full border-separate border-spacing-0.5 text-center text-xs tabular-nums">
          <thead>
            <tr className="text-muted-foreground">
              <th scope="col" className="sr-only">
                {t('day')}
              </th>
              {hours.map((h) => (
                <th key={h} scope="col" className="px-0.5 font-normal">
                  {hourLabel(h)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {grid.map((cells, d) => (
              <tr key={d}>
                <th
                  scope="row"
                  className="bg-card text-muted-foreground sticky start-0 pe-2 text-start font-normal"
                >
                  {weekday(d, locale, 'short')}
                </th>
                {cells.map((c, i) => {
                  const v = metricValue(c, metric);
                  const label = t('cell', {
                    day: weekday(d, locale, 'long'),
                    hour: hourLabel(hours[i]),
                    made: c.made,
                    inbound: c.inbound,
                    missed: c.missed,
                    talk: formatMinutes(c.talkSeconds),
                  });
                  return (
                    <td
                      key={hours[i]}
                      title={label}
                      className={cn(
                        'text-foreground h-7 min-w-9 rounded-sm px-1 whitespace-nowrap',
                        HEAT[heatStep(v, top)]
                      )}
                    >
                      <span aria-hidden>
                        {v > 0 ? (
                          value(v)
                        ) : (
                          <span className="text-muted-foreground">·</span>
                        )}
                      </span>
                      <span className="sr-only">{label}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
