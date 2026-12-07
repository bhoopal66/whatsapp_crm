'use client';

// The trend's recharts chart, loaded in its own chunk by trend-chart.tsx.

import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import type { CallMetric } from '@/lib/pbx/call-matrix-params';
import type { CallTrendPoint } from '@/lib/pbx/call-report-extras';
import { TALK_COLOR, TREND_SERIES } from './trend-chart';

const axis = {
  tickLine: false,
  axisLine: false,
  tick: { fontSize: 11, fill: 'var(--muted-foreground)' },
};
/** The bars the chosen metric is in; the others step back. */
const SHOWN: Record<CallMetric, readonly string[]> = {
  made: ['made'],
  connected: ['made'],
  inbound: ['answered', 'missed'],
  missed: ['missed'],
  talk: [],
  all: ['made', 'answered', 'missed'],
};

export function TrendPlot({
  data,
  labels,
  metric,
}: {
  data: (CallTrendPoint & { label: string })[];
  labels: Record<Exclude<keyof CallTrendPoint, 'key'>, string>;
  metric: CallMetric;
}) {
  return (
    <ResponsiveContainer width="100%" height={240}>
      <ComposedChart
        accessibilityLayer={false}
        data={data}
        margin={{ top: 5, right: 0, left: 0 }}
      >
        <CartesianGrid className="stroke-border stroke-1" vertical={false} />
        <XAxis dataKey="label" minTickGap={8} {...axis} />
        <YAxis yAxisId="calls" width={44} allowDecimals={false} {...axis} />
        <YAxis yAxisId="talk" orientation="right" width={44} {...axis} />
        <Tooltip
          cursor={{ fill: 'var(--muted)', opacity: 0.4 }}
          content={({ active, payload, label }) =>
            active && payload?.length ? (
              <div className="border-border bg-popover rounded-md border text-sm shadow-md">
                <p className="text-popover-foreground border-border border-b px-3 py-1.5 font-medium">
                  {label}
                </p>
                <div className="space-y-0.5 px-3 py-1.5">
                  {payload.map((p) => (
                    <p
                      key={String(p.dataKey)}
                      className="flex justify-between gap-6"
                    >
                      <span className="text-muted-foreground">
                        {labels[p.dataKey as keyof typeof labels]}
                      </span>
                      <span className="text-popover-foreground font-medium tabular-nums">
                        {p.value}
                      </span>
                    </p>
                  ))}
                </div>
              </div>
            ) : null
          }
        />
        {TREND_SERIES.map((s) => (
          <Bar
            key={s.key}
            yAxisId="calls"
            dataKey={s.key}
            stackId="calls"
            fill={s.color}
            fillOpacity={SHOWN[metric].includes(s.key) ? 1 : 0.4}
            stroke="var(--card)"
            strokeWidth={1}
            isAnimationActive={false}
          />
        ))}
        <Line
          yAxisId="talk"
          dataKey="talkMinutes"
          type="monotone"
          stroke={TALK_COLOR}
          strokeWidth={metric === 'talk' ? 3 : 2}
          dot={false}
          isAnimationActive={false}
        />
      </ComposedChart>
    </ResponsiveContainer>
  );
}
