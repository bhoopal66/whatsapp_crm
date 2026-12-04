'use client';

import { useCallback, useMemo, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { Skeleton } from '@/components/dashboard/skeleton';
import { Button } from '@/components/ui/button';
import type { CallMatrix } from '@/lib/pbx/call-matrix';
import type { CallReportParams } from '@/lib/pbx/call-matrix-params';
import {
  callBoards,
  matrixView,
  shownHours,
  weekdayHourGrid,
  type MatrixView,
} from '@/lib/pbx/call-matrix-view';
import { trendPoints } from '@/lib/pbx/call-report-extras';
import { cn } from '@/lib/utils';
import { CallBoards } from './boards';
import { HeatTable, type HeatTableProps } from './heat-table';
import { KpiCards } from './kpi-cards';
import { reportControls } from './report-url';
import { TeamCompare } from './team-compare';
import { CallTrend } from './trend-chart';
import type { MatrixError } from './use-call-matrix';
import { useReportFormat } from './use-report-format';
import { WeekdayHourGrid } from './weekday-hour-grid';
import { WorkTimes } from './work-times';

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
  /** People without calls are left out (the toolbar's box). */
  hideEmpty: boolean;
  onShowHidden: () => void;
  onClear: () => void;
  /** Show only this team's people (an id, or NO_TEAM). */
  onTeam: (team: string) => void;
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
  hideEmpty,
  onShowHidden,
  onClear,
  onTeam,
}: ReportBodyProps) {
  const t = useTranslations('CallReports');
  const f = useReportFormat(matrix.range);
  const hours = useMemo(
    () => shownHours(matrix, params.hours),
    [matrix, params.hours]
  );
  const boards = useMemo(() => callBoards(matrix, view), [matrix, view]);
  const trend = useMemo(
    () => trendPoints(matrix, view.indexes, hours),
    [matrix, view, hours]
  );
  const grid = useMemo(
    () => weekdayHourGrid(matrix, view.indexes, hours),
    [matrix, view, hours]
  );
  // Every team, whatever the filter: the comparison is how one is picked.
  const teams = useMemo(
    () =>
      reportControls(matrix).rows
        ? matrixView(
            matrix,
            { ...params, rows: 'teams', team: null, q: '', sort: null },
            { hideEmpty: false, nowHour }
          ).groups.flatMap((g) => (g.subtotal ? [g.subtotal] : []))
        : [],
    [matrix, params, nowHour]
  );
  // First and last calls count internal calls too, so the section takes
  // everyone the team and the search keep and hides by its own figures:
  // somebody the table left out may have rung a colleague.
  const listed = useMemo(
    () =>
      view.hidden > 0
        ? matrixView(matrix, params, { hideEmpty: false, nowHour }).people
        : view.people,
    [matrix, params, nowHour, view]
  );
  const onPerson = useCallback(
    (userId: string) =>
      onSlot({
        title:
          matrix.people.find((x) => x.userId === userId)?.name ??
          t('table.unnamed'),
        userIds: [userId],
        from: matrix.range.from,
        to: matrix.range.to,
        self: matrix.scope === 'self',
      }),
    [matrix, onSlot, t]
  );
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
          <WorkTimes
            matrix={matrix}
            people={listed}
            hideEmpty={hideEmpty}
            onShowHidden={onShowHidden}
          />
          <CallBoards boards={boards} matrix={matrix} onPerson={onPerson} />
          <div
            className={cn('grid gap-4', teams.length > 1 && 'xl:grid-cols-2')}
          >
            <CallTrend data={trend} metric={params.metric} />
            {teams.length > 1 && (
              <TeamCompare
                teams={teams}
                metric={params.metric}
                onTeam={onTeam}
              />
            )}
          </div>
          {params.tab === 'week' && (
            <WeekdayHourGrid grid={grid} hours={hours} metric={params.metric} />
          )}
        </>
      )}
    </div>
  );
}
