// The heat table's right-hand totals: which, and what they say.

import type { CallMatrixView } from '@/lib/pbx/call-matrix';
import type { CallMetric } from '@/lib/pbx/call-matrix-params';
import {
  changeRatio,
  metricValue,
  perDay,
  perPerson,
  type MatrixRow,
} from '@/lib/pbx/call-matrix-view';
import { formatPercent } from '@/lib/pbx/call-stats';
import type { ReportFormat } from './use-report-format';

export type TotalKey =
  | CallMetric
  | 'rate'
  | 'first'
  | 'last'
  | 'average'
  | 'delta'
  | 'members'
  | 'active'
  | 'perPerson';

export function totalKeys(
  view: CallMatrixView,
  rows: 'people' | 'teams',
  metric: CallMetric
): TotalKey[] {
  const base: TotalKey[] = [
    ...(metric === 'made' || metric === 'talk' ? [] : [metric]),
    'made',
    'talk',
    'rate',
  ];
  if (rows === 'teams')
    return ['members', 'active', ...base, 'perPerson', 'delta'];
  return view === 'day'
    ? [...base, 'first', 'last']
    : [...base, 'average', 'delta'];
}

export type Tone = 'good' | 'bad' | 'neutral';
export const TONE_CLASS: Record<Tone, string> = {
  good: 'text-success',
  bad: 'text-destructive',
  neutral: 'text-muted-foreground',
};

/** `+25%`, `−10%`; null without a past to compare with. */
export function changeText(ratio: number | null): string | null {
  if (ratio === null) return null;
  const n = formatPercent(Math.abs(ratio));
  return n === '0%' ? n : `${ratio > 0 ? '+' : '−'}${n}`;
}
export function changeTone(ratio: number | null, lowerIsBetter = false): Tone {
  if (ratio === null || Math.abs(ratio) < 0.005) return 'neutral';
  return ratio > 0 !== lowerIsBetter ? 'good' : 'bad';
}

/** A total's text and its tone; `newText` when there was nothing before. */
export function totalText(
  row: MatrixRow,
  key: TotalKey,
  metric: CallMetric,
  f: ReportFormat,
  newText: string
): { text: string; tone?: Tone } {
  const person = row.kind === 'person' || row.kind === 'unassigned';
  const x = row.figures;
  switch (key) {
    case 'rate':
      return { text: formatPercent(x.made > 0 ? x.connected / x.made : null) };
    case 'first':
      return { text: f.time(x.firstAt) };
    case 'last':
      return { text: f.time(x.lastAt) };
    case 'average':
    case 'perPerson': {
      const v =
        key === 'average'
          ? perDay(row, metric)
          : person
            ? null
            : perPerson(row, metric);
      return { text: v === null ? '—' : f.average(v, metric) };
    }
    case 'members':
    case 'active':
      return { text: person ? '' : f.nf(row[key]) };
    case 'delta': {
      const now = metricValue(x, metric);
      const ratio = changeRatio(now, metricValue(row.previous, metric));
      return {
        text: changeText(ratio) ?? (now > 0 ? newText : '—'),
        tone: changeTone(ratio, metric === 'missed'),
      };
    }
    default:
      return { text: f.metric(metricValue(x, key), key) };
  }
}
