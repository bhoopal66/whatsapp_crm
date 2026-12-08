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

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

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

  const renderTooltip = ({ active, payload }: TooltipContentProps) => {
    const point = payload?.[0]?.payload as ChartPoint | undefined;
    if (!active || !point) return null;
    return (
      <div className="border-border bg-popover text-popover-foreground rounded-md border px-2.5 py-1.5 text-xs shadow-md">
        <p className="text-muted-foreground mb-1 tabular-nums">
          {fmt.clock(point.at)}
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
            <div className="h-40">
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
