'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Download,
  Gauge,
  Info,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

import { EmptyState } from '@/components/dashboard/empty-state';
import { Skeleton } from '@/components/dashboard/skeleton';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  coverage,
  needsCoaching,
  scoreTrend,
  shareOf,
  type CallQualityFigures,
  type CallQualityReport,
} from '@/lib/reports/call-quality';
import { DEFAULT_FUNNEL_RANGE } from '@/lib/reports/funnel';
import { shownReport } from '@/lib/reports/shown-report';
import { RANGE_PRESETS, type RangePreset } from '@/lib/team-activity/range';
import { cn } from '@/lib/utils';

type LoadError = 'load' | 'notMigrated';

function viewerZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// A fixed locale, as on the other reports: the server render and the
// browser print the same digits, and an Arabic page does not mix
// Arabic-Indic and Latin digits in one table.
const nf = new Intl.NumberFormat('en-US');
const scoreNf = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const signedNf = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
  signDisplay: 'exceptZero',
});
const pct = (n: number | null) => (n === null ? '—' : `${nf.format(n)}%`);

export default function CallQualityPage() {
  const t = useTranslations('CallQuality');
  const [range, setRange] = useState<RangePreset>(DEFAULT_FUNNEL_RANGE);
  const [loaded, setLoaded] = useState<{
    report: CallQualityReport;
    key: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // The viewer's zone is added at request time (never rendered).
  const withZone = useCallback(
    () => new URLSearchParams({ range, tz: viewerZone() }).toString(),
    [range]
  );

  useEffect(() => {
    let cancelled = false;
    const key = withZone();
    void fetch(`/api/reports/call-quality?${key}`)
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as {
          report?: CallQualityReport;
        } | null;
        if (cancelled) return;
        if (!res.ok || !body?.report) {
          setError(res.status === 503 ? 'notMigrated' : 'load');
          return;
        }
        setError(null);
        setLoaded({ report: body.report, key });
      })
      .catch(() => {
        if (!cancelled) setError('load');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [withZone, reloadKey]);

  const queryKey = useMemo(() => withZone(), [withZone]);
  const reload = useCallback(() => {
    setLoading(true);
    setReloadKey((k) => k + 1);
  }, []);

  // Figures fetched for another period are not shown under this one.
  const report = shownReport(loaded, queryKey)?.report ?? null;
  const periodItems = Object.fromEntries(
    RANGE_PRESETS.map((p) => [p, t(`periods.${p}`)])
  ) as Record<string, string>;

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-muted-foreground text-xs font-medium">
            {t('period')}
          </span>
          <Select
            value={range}
            items={periodItems}
            onValueChange={(v: unknown) => {
              if (
                typeof v === 'string' &&
                (RANGE_PRESETS as readonly string[]).includes(v)
              ) {
                setLoading(true);
                setRange(v as RangePreset);
              }
            }}
          >
            <SelectTrigger
              className="w-full min-w-0 sm:w-40"
              aria-label={t('period')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(periodItems).map(([v, l]) => (
                <SelectItem key={v} value={v}>
                  {l}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon-lg"
            onClick={reload}
            disabled={loading}
            aria-label={t('refresh')}
          >
            {loading ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <RefreshCw className="size-4" />
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="lg"
            onClick={() =>
              window.location.assign(
                `/api/reports/call-quality/export?${withZone()}`
              )
            }
          >
            <Download className="size-4" />
            {t('download')}
          </Button>
        </div>
      </div>

      <div className="border-border bg-card text-muted-foreground flex gap-3 rounded-xl border px-4 py-3 text-sm">
        <Info className="text-info mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p>{t('intro')}</p>
          <p>{t('coachingNote')}</p>
          <p>{t('peopleNote')}</p>
        </div>
      </div>

      {error && (
        <div className="border-destructive/30 bg-destructive-soft text-destructive flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm">
          <span>
            {error === 'notMigrated' ? t('notMigrated') : t('loadFailed')}
          </span>
          {error === 'load' && (
            <Button type="button" variant="outline" onClick={reload}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {!report ? (
        loading ? (
          <Skeleton className="h-[280px] w-full rounded-xl" />
        ) : null
      ) : report.rows.length === 0 ? (
        <EmptyState
          icon={Gauge}
          title={t('empty.title')}
          hint={t('empty.hint')}
        />
      ) : (
        <QualityTable report={report} loading={loading} />
      )}
    </div>
  );
}

function TrendCell({ f }: { f: CallQualityFigures }) {
  const t = useTranslations('CallQuality');
  const trend = scoreTrend(f);
  if (!trend) return <span className="text-muted-foreground">—</span>;
  const Icon =
    trend.trend === 'up'
      ? ArrowUpRight
      : trend.trend === 'down'
        ? ArrowDownRight
        : ArrowRight;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1',
        trend.trend === 'up' && 'text-success',
        trend.trend === 'down' && 'text-destructive',
        trend.trend === 'steady' && 'text-muted-foreground'
      )}
      title={t('trendTitle', { before: scoreNf.format(f.prevAvgScore!) })}
    >
      <Icon className="size-3.5" aria-hidden />
      <span className="sr-only">{t(`trend.${trend.trend}`)}</span>
      <span dir="ltr">{signedNf.format(trend.delta)}</span>
    </span>
  );
}

/** Scores 1-5, 6-7 and 8-10 as one bar, each part its share of the scored calls. */
function SpreadCell({ f }: { f: CallQualityFigures }) {
  const t = useTranslations('CallQuality');
  if (f.scored === 0) return <span className="text-muted-foreground">—</span>;
  const parts = [
    { n: f.low, tone: 'bg-destructive', key: 'low' },
    { n: f.mid, tone: 'bg-warning', key: 'mid' },
    { n: f.high, tone: 'bg-success', key: 'high' },
  ] as const;
  const label = t('spreadLabel', {
    low: f.low,
    mid: f.mid,
    high: f.high,
  });
  return (
    <div className="flex items-center justify-end gap-2" title={label}>
      <div
        dir="ltr"
        className="bg-muted flex h-2 w-24 overflow-hidden rounded-full"
        role="img"
        aria-label={label}
      >
        {parts.map((p) =>
          p.n > 0 ? (
            <div
              key={p.key}
              className={p.tone}
              style={{ width: `${(p.n / f.scored) * 100}%` }}
            />
          ) : null
        )}
      </div>
      <span dir="ltr" className="text-muted-foreground text-xs tabular-nums">
        {nf.format(f.low)}/{nf.format(f.mid)}/{nf.format(f.high)}
      </span>
    </div>
  );
}

function QualityTable({
  report,
  loading,
}: {
  report: CallQualityReport;
  loading: boolean;
}) {
  const t = useTranslations('CallQuality');
  const head = 'px-3 py-2 text-end font-medium whitespace-nowrap';

  const cells = (f: CallQualityFigures) => (
    <>
      <td className="px-3 py-2 text-end tabular-nums">
        {t('analysedOf', {
          analysed: nf.format(f.analysed),
          transcribed: nf.format(f.transcribed),
        })}
        <span className="text-muted-foreground ms-1 text-xs">
          ({pct(coverage(f))})
        </span>
      </td>
      <td className="px-3 py-2 text-end font-medium tabular-nums">
        {f.avgScore === null ? '—' : scoreNf.format(f.avgScore)}
        {f.scored > 0 && (
          <span className="text-muted-foreground ms-1 text-xs font-normal">
            ({nf.format(f.scored)})
          </span>
        )}
      </td>
      <td className="px-3 py-2 text-end tabular-nums">
        <TrendCell f={f} />
      </td>
      <td className="px-3 py-2 text-end">
        <SpreadCell f={f} />
      </td>
      <td className="px-3 py-2 text-end tabular-nums">
        <span className="text-success">
          {pct(shareOf(f.positive, f.analysed))}
        </span>
        <span className="text-muted-foreground"> · </span>
        <span className="text-destructive">
          {pct(shareOf(f.negative, f.analysed))}
        </span>
      </td>
      <td className="px-3 py-2 text-end tabular-nums">
        {pct(shareOf(f.engaged, f.analysed))}
      </td>
    </>
  );

  return (
    <div
      className={cn(
        'border-border bg-card overflow-x-auto rounded-xl border transition-opacity',
        loading && 'opacity-60'
      )}
      aria-busy={loading}
    >
      <table className="w-full min-w-[860px] text-sm">
        <thead>
          <tr className="border-border text-muted-foreground border-b text-start text-xs">
            <th scope="col" className="px-4 py-2 text-start font-medium">
              {t('columns.person')}
            </th>
            <th scope="col" className={head}>
              {t('columns.analysed')}
            </th>
            <th scope="col" className={head}>
              {t('columns.avgScore')}
            </th>
            <th scope="col" className={head}>
              {t('columns.trend')}
            </th>
            <th scope="col" className={head}>
              {t('columns.spread')}
            </th>
            <th scope="col" className={head}>
              {t('columns.mood')}
            </th>
            <th scope="col" className={head}>
              {t('columns.engaged')}
            </th>
          </tr>
        </thead>
        <tbody>
          {report.rows.map((r) => (
            <tr key={r.userId} className="border-border border-b">
              <td className="px-4 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{r.name || '—'}</span>
                  {needsCoaching(r) && (
                    <Badge className="bg-warning-soft text-warning">
                      {t('coachingBadge')}
                    </Badge>
                  )}
                </div>
              </td>
              {cells(r)}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="bg-card-2 font-medium">
            <th scope="row" className="px-4 py-2 text-start">
              {t('total')}
            </th>
            {cells(report.totals)}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
