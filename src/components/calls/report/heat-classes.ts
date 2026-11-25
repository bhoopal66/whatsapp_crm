// The heat table's colours: one hue a metric, six steps mixed into the
// card so both modes work. Static strings, or Tailwind never sees them.

import type { CallMetric } from '@/lib/pbx/call-matrix-params';
import type { HeatStep } from '@/lib/pbx/call-matrix-view';

const PRIMARY = [
  'bg-[color-mix(in_oklab,var(--primary)_8%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_16%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_24%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_32%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_41%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--primary)_50%,var(--card))]',
];
const CHART2 = [
  'bg-[color-mix(in_oklab,var(--chart-2)_8%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--chart-2)_16%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--chart-2)_24%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--chart-2)_32%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--chart-2)_41%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--chart-2)_50%,var(--card))]',
];
const SUCCESS = [
  'bg-[color-mix(in_oklab,var(--success)_8%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--success)_16%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--success)_24%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--success)_32%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--success)_41%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--success)_50%,var(--card))]',
];
const INFO = [
  'bg-[color-mix(in_oklab,var(--info)_8%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--info)_16%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--info)_24%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--info)_32%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--info)_41%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--info)_50%,var(--card))]',
];
const DESTRUCTIVE = [
  'bg-[color-mix(in_oklab,var(--destructive)_8%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--destructive)_16%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--destructive)_24%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--destructive)_32%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--destructive)_41%,var(--card))]',
  'bg-[color-mix(in_oklab,var(--destructive)_50%,var(--card))]',
];

const STEPS: Record<CallMetric, readonly string[]> = {
  made: PRIMARY,
  talk: CHART2,
  connected: SUCCESS,
  inbound: INFO,
  missed: DESTRUCTIVE,
  all: PRIMARY,
};

/** The background of a step; none for 0. */
export const heatClass = (metric: CallMetric, step: HeatStep): string =>
  step === 0 ? '' : STEPS[metric][step - 1];

export const heatSteps = (metric: CallMetric) => STEPS[metric];
