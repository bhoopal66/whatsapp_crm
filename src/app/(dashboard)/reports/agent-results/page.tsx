'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, Info, Loader2, RefreshCw, Trophy } from 'lucide-react';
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
  agentResultsColumns,
  approvalRate,
  flagBusyNoResults,
  noOutcomes,
  type AgentResultsFigures,
  type AgentResultsReport,
} from '@/lib/reports/agent-results';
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

// A fixed locale, as on the funnel page: the server render and the
// browser must print the same digits, and an Arabic page must not mix
// Arabic-Indic and Latin digits in one table.
const nf = new Intl.NumberFormat('en-US');
const amountNf = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const count = (n: number | null) => (n === null ? '—' : nf.format(n));
const amount = (a: string | null) =>
  a === null ? '—' : amountNf.format(Number(a));
const rate = (f: AgentResultsFigures) => {
  const r = approvalRate(f);
  return r === null ? '—' : `${nf.format(r)}%`;
};

export default function AgentResultsPage() {
  const t = useTranslations('AgentResults');
  const [range, setRange] = useState<RangePreset>(DEFAULT_FUNNEL_RANGE);
  const [loaded, setLoaded] = useState<{
    report: AgentResultsReport;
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
    void fetch(`/api/reports/agent-results?${key}`)
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as {
          report?: AgentResultsReport;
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
  const flagged = useMemo(
    () => (report ? flagBusyNoResults(report.rows) : new Set<string>()),
    [report]
  );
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
                `/api/reports/agent-results/export?${withZone()}`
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
          <p>{t('busyNote')}</p>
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
      ) : (
        <>
          {noOutcomes(report.totals) && (
            <EmptyState
              icon={Trophy}
              title={t('empty.title')}
              hint={t('empty.hint')}
            />
          )}
          {report.rows.length > 0 && (
            <ResultsTable report={report} flagged={flagged} loading={loading} />
          )}
        </>
      )}
    </div>
  );
}

function ResultsTable({
  report,
  flagged,
  loading,
}: {
  report: AgentResultsReport;
  flagged: Set<string>;
  loading: boolean;
}) {
  const t = useTranslations('AgentResults');
  const cols = agentResultsColumns(report);
  // The first activity column carries the separator.
  const sep = 'border-border border-s';
  const head = 'px-3 py-2 text-end font-medium whitespace-nowrap';

  const cells = (f: AgentResultsFigures) => (
    <>
      <td className="px-3 py-2 text-end tabular-nums">{count(f.submitted)}</td>
      <td className="px-3 py-2 text-end tabular-nums">{count(f.approved)}</td>
      <td className="px-3 py-2 text-end tabular-nums">{count(f.declined)}</td>
      <td className="px-3 py-2 text-end tabular-nums">{count(f.unfunded)}</td>
      <td className="px-3 py-2 text-end tabular-nums">{rate(f)}</td>
      <td className="px-3 py-2 text-end font-medium tabular-nums">
        {amount(f.approvedAmount)}
      </td>
      {cols.commission && (
        <td className="px-3 py-2 text-end tabular-nums">
          {amount(f.expectedCommission)}
        </td>
      )}
      {cols.messages && (
        <td
          className={cn(
            'text-muted-foreground px-3 py-2 text-end tabular-nums',
            sep
          )}
        >
          {count(f.messagesSent)}
        </td>
      )}
      {cols.calls && (
        <td
          className={cn(
            'text-muted-foreground px-3 py-2 text-end tabular-nums',
            !cols.messages && sep
          )}
        >
          {count(f.callsMade)}
        </td>
      )}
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
      <table className="w-full min-w-[820px] text-sm">
        <thead>
          <tr className="border-border text-muted-foreground border-b text-start text-xs">
            <th scope="col" className="px-4 py-2 text-start font-medium">
              {t('columns.person')}
            </th>
            <th scope="col" className={head}>
              {t('columns.submitted')}
            </th>
            <th scope="col" className={head}>
              {t('columns.approved')}
            </th>
            <th scope="col" className={head}>
              {t('columns.declined')}
            </th>
            <th scope="col" className={head}>
              {t('columns.unfunded')}
            </th>
            <th scope="col" className={head}>
              {t('columns.approvalRate')}
            </th>
            <th scope="col" className={head}>
              {t('columns.approvedAmount')}
            </th>
            {cols.commission && (
              <th scope="col" className={head}>
                {t('columns.expectedCommission')}
              </th>
            )}
            {cols.messages && (
              <th scope="col" className={cn(head, sep)}>
                {t('columns.messagesSent')}
              </th>
            )}
            {cols.calls && (
              <th scope="col" className={cn(head, !cols.messages && sep)}>
                {t('columns.callsMade')}
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {report.rows.map((r) => (
            <tr key={r.userId} className="border-border border-b">
              <td className="px-4 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{r.name || '—'}</span>
                  {flagged.has(r.userId) && (
                    <Badge className="bg-warning-soft text-warning">
                      {t('busyBadge')}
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
