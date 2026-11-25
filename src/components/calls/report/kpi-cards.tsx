'use client';

import { useLocale, useTranslations } from 'next-intl';

import type { CallMatrix, CallMatrixRange } from '@/lib/pbx/call-matrix';
import { periodLabel } from '@/lib/pbx/call-matrix-params';
import {
  callKpis,
  changeRatio,
  formatMinutes,
  isCounted,
  type KpiFigure,
  type MatrixView,
} from '@/lib/pbx/call-matrix-view';
import { formatDuration, formatPercent } from '@/lib/pbx/call-stats';
import { deltaPoints, zoneDay } from '@/lib/pbx/call-stats-ui';
import { cn } from '@/lib/utils';
import { TONE_CLASS, changeText, changeTone, type Tone } from './totals';

/** The days compared with, and the time they are cut at (null: whole). */
export function comparedWith(
  range: CallMatrixRange,
  locale: string
): { period: string; until: string | null } {
  const clock = (l: string) =>
    new Intl.DateTimeFormat(l, {
      timeZone: range.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(range.previousTo));
  const last = new Date(Date.parse(range.previousTo) - 1).toISOString();
  return {
    period: periodLabel(
      'custom',
      zoneDay(range.previousFrom, range.timeZone),
      zoneDay(last, range.timeZone),
      locale
    ),
    until: clock('en-GB') === '00:00' ? null : clock(locale),
  };
}

export function KpiCards({
  matrix,
  view,
}: {
  matrix: CallMatrix;
  view: MatrixView;
}) {
  const t = useTranslations('CallReports');
  const locale = useLocale();
  const nf = (n: number) => new Intl.NumberFormat(locale).format(n);
  const k = callKpis(view);
  const compared = comparedWith(matrix.range, locale);

  const change = (
    f: KpiFigure,
    opts: { points?: boolean; quiet?: boolean; format: (n: number) => string }
  ): { text: string; tone: Tone; title?: string } => {
    if (f.value === null || f.previous === null)
      return { text: '—', tone: 'neutral' };
    const title = t('kpi.before', { value: opts.format(f.previous) });
    if (opts.points) {
      const diff = f.value - f.previous;
      const n = deltaPoints(diff);
      return {
        text: t('kpi.points', { sign: n === 0 ? '' : diff > 0 ? '+' : '−', n }),
        tone: n === 0 ? 'neutral' : changeTone(diff),
        title,
      };
    }
    const ratio = changeRatio(f.value, f.previous);
    return {
      text: changeText(ratio) ?? (f.value > 0 ? t('kpi.new') : '—'),
      tone: opts.quiet ? 'neutral' : changeTone(ratio),
      title,
    };
  };
  const card = (
    key: string,
    label: string,
    value: string,
    c: ReturnType<typeof change>,
    note?: string
  ) => (
    <div
      key={key}
      className="border-border bg-card min-w-0 rounded-xl border px-4 py-3"
    >
      <dt className="text-muted-foreground truncate text-xs">{label}</dt>
      <dd className="mt-1 flex flex-wrap items-baseline gap-x-2">
        <span
          dir="ltr"
          className="text-xl font-semibold tracking-tight tabular-nums"
        >
          {value}
        </span>
        <span
          dir="auto"
          title={c.title}
          className={cn('text-xs font-medium tabular-nums', TONE_CLASS[c.tone])}
        >
          {c.text}
        </span>
        {note && (
          <span className="text-muted-foreground w-full truncate text-xs">
            {note}
          </span>
        )}
      </dd>
    </div>
  );
  const count = (n: number | null) => (n === null ? '—' : nf(n));
  const people = view.people.filter(isCounted).length;

  return (
    <section className="space-y-2">
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {card(
          'made',
          t('kpi.made'),
          count(k.made.value),
          change(k.made, { format: nf })
        )}
        {card(
          'rate',
          t('kpi.rate'),
          formatPercent(k.rate.value),
          change(k.rate, { points: true, format: formatPercent })
        )}
        {card(
          'talk',
          t('kpi.talk'),
          formatMinutes(k.talk.value ?? 0),
          change(k.talk, { format: formatMinutes })
        )}
        {card(
          'average',
          t('kpi.average'),
          formatDuration(k.average.value),
          change(k.average, { quiet: true, format: formatDuration })
        )}
        {card(
          'incoming',
          t('kpi.incoming'),
          count(k.answered.value),
          change(k.answered, { format: nf }),
          t('kpi.missed', { count: k.missed.value ?? 0 })
        )}
        {matrix.scope !== 'self' &&
          card(
            'active',
            t('kpi.active'),
            count(k.active.value),
            change(k.active, { format: nf }),
            t('kpi.of', { count: people })
          )}
      </dl>
      <p className="text-muted-foreground text-xs">
        {compared.until
          ? t('kpi.comparedUntil', {
              period: compared.period,
              time: compared.until,
            })
          : t('kpi.compared', { period: compared.period })}
      </p>
    </section>
  );
}
