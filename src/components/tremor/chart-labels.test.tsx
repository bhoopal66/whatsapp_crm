import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DailyTrendChart } from '@/components/calls/call-stats-charts';

import { BarChart } from './bar-chart';
import {
  AvailableChartColors,
  type AvailableChartColorsKeys,
  getColorClassName,
} from './chart-colors';

// Recharts draws nothing without a browser: stand-ins note what each axis
// is given.
type Axis = {
  tick?: { fill?: string; style?: { fontSize?: number; direction?: string } };
  width?: number | 'auto';
};
const axes = vi.hoisted(() => ({ x: [] as Axis[], y: [] as Axis[] }));

vi.mock('recharts', () => {
  const Box = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Nothing = () => null;
  const noted = (into: Axis[]) =>
    function StandIn(props: Axis) {
      into.push(props);
      return null;
    };
  return {
    ResponsiveContainer: Box,
    BarChart: Box,
    ComposedChart: Box,
    XAxis: noted(axes.x),
    YAxis: noted(axes.y),
    Bar: Nothing,
    CartesianGrid: Nothing,
    Label: Nothing,
    Legend: Nothing,
    Line: Nothing,
    Tooltip: Nothing,
  };
});

const bars = (layout: 'horizontal' | 'vertical') => (
  <BarChart
    data={[{ day: 'Mon', Calls: 1200 }]}
    index="day"
    categories={['Calls']}
    layout={layout}
    yAxisWidth={120}
  />
);
const trend = (
  <DailyTrendChart
    data={[
      {
        day: '24/12',
        inboundAnswered: 1,
        outbound: 2,
        missed: 3,
        talkMinutes: 4,
      },
    ]}
    labels={{
      inboundAnswered: 'In',
      outbound: 'Out',
      missed: 'Missed',
      talkMinutes: 'Minutes',
    }}
  />
);

beforeEach(() => {
  axes.x.length = 0;
  axes.y.length = 0;
});

describe('the labels of a chart', () => {
  it.each([
    ['bars', bars('horizontal'), 2],
    ['bars with names at the side', bars('vertical'), 2],
    ['calls per day', trend, 3],
  ])('%s: every axis gives them their look', (_, chart, count) => {
    renderToStaticMarkup(chart);
    const all = [...axes.x, ...axes.y];
    expect(all).toHaveLength(count);
    for (const axis of all) {
      expect(axis.tick?.fill).toBe('var(--muted-foreground)');
      expect(axis.tick?.style?.fontSize).toBe(12);
      // Or an Arabic page draws the labels at the side over the bars.
      expect(axis.tick?.style?.direction).toBe('ltr');
    }
  });

  it.each([
    ['bars', bars('horizontal'), ['auto']],
    ['calls per day', trend, ['auto', 'auto']],
    ['names, which break to fit', bars('vertical'), [120]],
  ])('%s: the axis has room for them', (_, chart, widths) => {
    renderToStaticMarkup(chart);
    expect(axes.y.map((axis) => axis.width)).toEqual(widths);
  });

  it('a mark in the legend has the colour of its bars', () => {
    const unknown = 'none' as AvailableChartColorsKeys;
    for (const color of [...AvailableChartColors, unknown])
      expect(getColorClassName(color, 'bg').replace('bg-', 'fill-')).toBe(
        getColorClassName(color, 'fill')
      );
  });
});
