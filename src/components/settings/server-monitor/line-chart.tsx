'use client';

import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'recharts';
import { useLocale } from 'next-intl';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { localeDir } from '@/i18n/locales';
import { roundHourTicks } from '@/lib/server-monitor/format';

import type { MonitorFormat } from './use-monitor-format';

/** One history step: `[at, average CPU %, highest CPU %, memory in use %]`. */
export interface ChartPoint {
  at: number;
  avg: number;
  peak: number;
  mem: number;
}

export interface ChartSeries {
  key: 'avg' | 'peak' | 'mem';
  name: string;
  /** A CSS colour: the accent for data, grey for a de-emphasised series. */
  color: string;
  /** Fill under the line at about 10 % opacity. */
  area?: boolean;
}

/** The data colour follows the workspace accent and the light/dark mode. */
export const ACCENT = 'var(--chart-1)';
export const MUTED = 'var(--muted-foreground)';

const Y_TICKS = [0, 50, 100];
/**
 * X-axis ticks on round hours, this many apart; on a narrow chart
 * `minTickGap` drops the ones that would collide.
 */
const TICK_HOURS = 6;

function LineKey({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      className="inline-block h-0.5 w-3 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
    />
  );
}

/**
 * A share over the last 24 hours on a fixed 0–100 % axis: 2 px lines with
 * round joins, no dots but the hovered one, hairline grid, and one tooltip
 * listing every series at the hovered time. Recharts' accessibility layer
 * moves the same tooltip with the arrow keys.
 */
export function MonitorLineChart({
  title,
  data,
  series,
  legend,
  summary,
  empty,
  fmt,
}: {
  title: string;
  data: ChartPoint[];
  series: ChartSeries[];
  legend: boolean;
  /** The screen-reader sentence: its average and highest value. */
  summary: string;
  /** Shown instead of the chart with fewer than 2 points. */
  empty: string;
  fmt: MonitorFormat;
}) {
  const enough = data.length >= 2;
  // The plot is drawn left to right in every language; its tooltip text
  // still reads in the page's own direction.
  const dir = localeDir(useLocale());
  const first = enough ? data[0].at : 0;
  const last = enough ? data[data.length - 1].at : 0;
  const sixHourly = roundHourTicks(first, last, TICK_HOURS);
  // A short history may hold no six-hour mark: then every round hour.
  const ticks =
    sixHourly.length >= 2 ? sixHourly : roundHourTicks(first, last, 1);

  const renderTooltip = ({ active, payload }: TooltipContentProps) => {
    const point = payload?.[0]?.payload as ChartPoint | undefined;
    if (!active || !point) return null;
    return (
      <div
        dir={dir}
        className="border-border bg-popover text-popover-foreground rounded-md border px-2.5 py-1.5 text-xs shadow-md"
      >
        <p className="text-muted-foreground mb-1 tabular-nums">
          {fmt.pointTime(point.at)}
        </p>
        <ul className="space-y-0.5">
          {series.map((s) => (
            <li key={s.key} className="flex items-center gap-2">
              <LineKey color={s.color} />
              <span className="text-foreground font-semibold">
                {fmt.pct(point[s.key])}
              </span>
              <span className="text-muted-foreground">{s.name}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  };

  return (
    <Card size="sm">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
        {legend && enough ? (
          <ul className="text-muted-foreground flex items-center gap-3 text-xs">
            {series.map((s) => (
              <li key={s.key} className="flex items-center gap-1.5">
                <LineKey color={s.color} />
                {s.name}
              </li>
            ))}
          </ul>
        ) : null}
      </CardHeader>
      <CardContent>
        {enough ? (
          <>
            <div dir="ltr" className="h-40">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={data}
                  margin={{ top: 6, right: 8, bottom: 0, left: 0 }}
                >
                  <CartesianGrid
                    vertical={false}
                    stroke="var(--border)"
                    strokeWidth={1}
                  />
                  <XAxis
                    dataKey="at"
                    type="number"
                    scale="time"
                    domain={['dataMin', 'dataMax']}
                    ticks={ticks}
                    tickFormatter={(v: number) => fmt.clock(v)}
                    minTickGap={40}
                    tickLine={false}
                    axisLine={{ stroke: 'var(--border)', strokeWidth: 1 }}
                    tick={{ fill: MUTED, fontSize: 11 }}
                    className="tabular-nums"
                  />
                  <YAxis
                    domain={[0, 100]}
                    ticks={Y_TICKS}
                    allowDataOverflow
                    tickFormatter={(v: number) => fmt.pct(v)}
                    width={40}
                    tickLine={false}
                    axisLine={false}
                    tick={{ fill: MUTED, fontSize: 11 }}
                    className="tabular-nums"
                  />
                  <Tooltip
                    content={renderTooltip}
                    cursor={{
                      stroke: MUTED,
                      strokeOpacity: 0.5,
                      strokeWidth: 1,
                    }}
                    isAnimationActive={false}
                  />
                  {series.map((s) =>
                    s.area ? (
                      <Area
                        key={s.key}
                        type="linear"
                        dataKey={s.key}
                        name={s.name}
                        stroke={s.color}
                        strokeWidth={2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        fill={s.color}
                        fillOpacity={0.1}
                        dot={false}
                        activeDot={{
                          r: 4,
                          strokeWidth: 2,
                          stroke: 'var(--card)',
                          fill: s.color,
                        }}
                        isAnimationActive={false}
                      />
                    ) : (
                      <Line
                        key={s.key}
                        type="linear"
                        dataKey={s.key}
                        name={s.name}
                        stroke={s.color}
                        strokeWidth={2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        dot={false}
                        activeDot={{
                          r: 4,
                          strokeWidth: 2,
                          stroke: 'var(--card)',
                          fill: s.color,
                        }}
                        isAnimationActive={false}
                      />
                    )
                  )}
                </ComposedChart>
              </ResponsiveContainer>
            </div>
            <p className="sr-only">{summary}</p>
          </>
        ) : (
          <p className="text-muted-foreground py-6 text-center text-sm">
            {empty}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
