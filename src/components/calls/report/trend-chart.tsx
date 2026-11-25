'use client';

import dynamic from 'next/dynamic';
import { useLocale, useTranslations } from 'next-intl';

import { Skeleton } from '@/components/dashboard/skeleton';
import type { CallMetric } from '@/lib/pbx/call-matrix-params';
import type { CallTrendPoint } from '@/lib/pbx/call-report-extras';

// recharts is heavy: its own chunk, client-only, behind a skeleton.
const TrendPlot = dynamic(
  () => import('./trend-plot').then((m) => m.TrendPlot),
  { ssr: false, loading: () => <Skeleton className="h-[240px] w-full" /> }
);

export const TREND_SERIES = [
  { key: 'made', color: 'var(--primary)' },
  { key: 'answered', color: 'var(--chart-3)' },
  { key: 'missed', color: 'var(--destructive)' },
] as const;
export const TALK_COLOR = 'var(--chart-2)';

/** Calls a day (an hour, in the daily report) and the minutes spoken. */
export function CallTrend({
  data,
  metric,
}: {
  /** trendPoints(matrix, indexes, hours). */
  data: CallTrendPoint[];
  metric: CallMetric;
}) {
  const t = useTranslations('CallReportExtras.trend');
  const locale = useLocale();
  const hourly = data[0]?.key.includes(':') ?? false;
  const day = new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
  });
  const points = data.map((p) => ({
    ...p,
    label: hourly ? p.key : day.format(Date.parse(`${p.key}T00:00:00Z`)),
  }));
  const labels = {
    made: t('made'),
    answered: t('answered'),
    missed: t('missed'),
    talkMinutes: t('talkMinutes'),
  };
  const empty = data.every(
    (p) => p.made + p.answered + p.missed + p.talkMinutes === 0
  );
  const title = t(hourly ? 'titleHour' : 'titleDay');
  return (
    <section className="border-border bg-card relative overflow-hidden rounded-xl border p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      <ul className="text-muted-foreground mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {TREND_SERIES.map((s) => (
          <li key={s.key} className="flex items-center gap-1.5">
            <span
              aria-hidden
              className="size-2 rounded-xs"
              style={{ background: s.color }}
            />
            {labels[s.key]}
          </li>
        ))}
        <li className="flex items-center gap-1.5">
          <span
            aria-hidden
            className="h-0.5 w-3"
            style={{ background: TALK_COLOR }}
          />
          {labels.talkMinutes}
        </li>
      </ul>
      {empty ? (
        <p className="text-muted-foreground py-6 text-center text-sm">
          {t('empty')}
        </p>
      ) : (
        <>
          {/* Time runs left to right in every language. */}
          <div dir="ltr" aria-hidden>
            <TrendPlot data={points} labels={labels} metric={metric} />
          </div>
          <table className="sr-only">
            <caption>{title}</caption>
            <thead>
              <tr>
                <th scope="col">{t(hourly ? 'hour' : 'day')}</th>
                {Object.values(labels).map((l) => (
                  <th key={l} scope="col">
                    {l}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.key}>
                  <th scope="row">{p.label}</th>
                  <td>{p.made}</td>
                  <td>{p.answered}</td>
                  <td>{p.missed}</td>
                  <td>{p.talkMinutes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
