'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { Skeleton } from '@/components/dashboard/skeleton';
import { Button } from '@/components/ui/button';
import type { CallMatrix } from '@/lib/pbx/call-matrix';
import type { CallReportParams } from '@/lib/pbx/call-matrix-params';
import type { MatrixView } from '@/lib/pbx/call-matrix-view';
import { HeatTable, type HeatTableProps } from './heat-table';
import { KpiCards } from './kpi-cards';
import type { MatrixError } from './use-call-matrix';
import { useReportFormat } from './use-report-format';

/** A line in place of the report, with at most one thing to do. */
export function ReportNotice({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children?: ReactNode;
}) {
  return (
    <div
      role="status"
      className="border-border bg-card flex flex-col items-center gap-2 rounded-xl border px-4 py-12 text-center"
    >
      <p className="text-sm font-medium">{title}</p>
      {hint && <p className="text-muted-foreground text-sm">{hint}</p>}
      {children}
    </div>
  );
}

export function ReportError({
  error,
  onRetry,
}: {
  error: MatrixError;
  onRetry: () => void;
}) {
  const t = useTranslations('CallReports.state');
  return (
    <ReportNotice title={t(error)}>
      {error === 'failed' && (
        <Button variant="outline" onClick={onRetry}>
          {t('retry')}
        </Button>
      )}
    </ReportNotice>
  );
}

export function ReportSkeleton() {
  const t = useTranslations('CallReports.state');
  return (
    <div role="status" aria-busy className="space-y-4">
      <span className="sr-only">{t('loading')}</span>
      <Skeleton className="h-6 w-56" />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 2xl:grid-cols-6">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-20 rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-96 rounded-xl" />
    </div>
  );
}

export interface ReportBodyProps extends Omit<HeatTableProps, 'params'> {
  params: CallReportParams;
  matrix: CallMatrix;
  view: MatrixView;
  onShowHidden: () => void;
  onClear: () => void;
}

/** One period's figures and its table. */
export function ReportBody({
  matrix,
  view,
  params,
  nowHour,
  onSlot,
  onSort,
  expanded,
  onToggle,
  onShowHidden,
  onClear,
}: ReportBodyProps) {
  const t = useTranslations('CallReports');
  const f = useReportFormat(matrix.range);
  const empty = view.people.length === 0 && !view.unassigned;
  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold">
        {f.period}
        {matrix.range.running && (
          <span className="text-muted-foreground ms-2 text-sm font-normal">
            {t('table.soFar')}
          </span>
        )}
      </h2>
      {empty ? (
        matrix.people.length === 0 ? (
          <ReportNotice title={t('state.empty')} hint={t('state.nobody')} />
        ) : (
          <ReportNotice title={t('state.empty')} hint={t('state.emptyHint')}>
            <Button variant="outline" onClick={onClear}>
              {t('state.clear')}
            </Button>
          </ReportNotice>
        )
      ) : (
        <>
          <KpiCards matrix={matrix} view={view} />
          {/* PLACE: trend-chart.tsx (more than one day) */}
          {/* PLACE: team-compare.tsx (rows `teams`) */}
          <section className="border-border bg-card overflow-hidden rounded-xl border">
            <HeatTable
              matrix={matrix}
              view={view}
              params={params}
              nowHour={nowHour}
              onSlot={onSlot}
              onSort={onSort}
              expanded={expanded}
              onToggle={onToggle}
            />
          </section>
          {view.hidden > 0 && (
            <p className="text-muted-foreground text-xs">
              {t('table.hidden', { count: view.hidden })}
              {' · '}
              <button
                type="button"
                onClick={onShowHidden}
                className="text-primary focus-visible:ring-ring rounded outline-none hover:underline focus-visible:ring-2"
              >
                {t('table.show')}
              </button>
            </p>
          )}
          {/* PLACE: weekday-hour-grid.tsx (week) */}
          {/* PLACE: boards.tsx (not scope `self`) */}
        </>
      )}
    </div>
  );
}
