'use client';

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { Printer } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { CallStatsReport } from '@/components/calls/call-stats-report';
import { BackLink } from '@/components/layout/back-link';
import { Button } from '@/components/ui/button';
import {
  callMatrixQuery,
  readCallReportParams,
  type CallSort,
} from '@/lib/pbx/call-matrix-params';
import { matrixView } from '@/lib/pbx/call-matrix-view';
import { zoneDay } from '@/lib/pbx/call-stats-ui';
import { DEFAULT_TIME_ZONE } from '@/lib/pbx/call-status';
import { cn } from '@/lib/utils';
import { ExportCsvButton } from './export-csv';
import { usePrintTable } from './print-table';
import {
  ReportBody,
  ReportError,
  ReportNotice,
  ReportSkeleton,
} from './report-body';
import { ReportPrint } from './report-print';
import { ReportToolbar } from './report-toolbar';
import {
  effectiveParams,
  hourIn,
  reportControls,
  writeReportParams,
} from './report-url';
import { SlotSheet } from './slot-sheet';
import type { ReportSlot } from './slots';
import { useCallMatrix } from './use-call-matrix';

/** localStorage: whether people without calls are left out. */
const HIDE_EMPTY_KEY = 'callReport.hideEmpty';

// In memory too: when storage is refused (private mode), or full, the box
// still works until the page is left.
let hideEmptyNow: boolean | null = null;
const hideEmptyListeners = new Set<() => void>();
const hideEmptyStore = {
  subscribe(listener: () => void) {
    hideEmptyListeners.add(listener);
    return () => {
      hideEmptyListeners.delete(listener);
    };
  },
  get() {
    if (hideEmptyNow === null)
      try {
        hideEmptyNow = localStorage.getItem(HIDE_EMPTY_KEY) === '1';
      } catch {
        hideEmptyNow = false;
      }
    return hideEmptyNow;
  },
  set(next: boolean) {
    hideEmptyNow = next;
    try {
      localStorage.setItem(HIDE_EMPTY_KEY, next ? '1' : '0');
    } catch {
      // Not remembered.
    }
    hideEmptyListeners.forEach((listener) => listener());
  },
};

const onShowHidden = () => hideEmptyStore.set(false);
const onSearch = (q: string) => writeReportParams({ q });
const onSort = (sort: CallSort | null) => writeReportParams({ sort });
const onClear = () => writeReportParams({ q: '', team: null });
const onTeam = (team: string) => writeReportParams({ team, rows: 'people' });

/** /calls/report: the Call report, by day, week, month or custom days. */
export function CallReports() {
  const t = useTranslations('CallReports');
  const search = useSearchParams();
  const asked = useMemo(
    () => readCallReportParams((k) => search.get(k)),
    [search]
  );
  const query = callMatrixQuery(asked, DEFAULT_TIME_ZONE);
  const { matrix, at, error, loading, refresh, ...state } =
    useCallMatrix(query);
  const hidden = useSyncExternalStore(
    hideEmptyStore.subscribe,
    hideEmptyStore.get,
    () => false
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [firstDay] = useState(() =>
    zoneDay(new Date().toISOString(), DEFAULT_TIME_ZONE)
  );
  const [slot, setSlot] = useState<ReportSlot | null>(null);
  const closeSlot = useCallback(() => setSlot(null), []);
  const { printing, print } = usePrintTable();

  const params = useMemo(() => effectiveParams(asked, matrix), [asked, matrix]);
  const controls = useMemo(() => reportControls(matrix), [matrix]);
  const hideEmpty = hidden && controls.people;
  const nowHour = matrix ? hourIn(at, matrix.range.timeZone) : null;
  const view = useMemo(
    () => matrix && matrixView(matrix, params, { hideEmpty, nowHour }),
    [matrix, params, hideEmpty, nowHour]
  );
  const onToggle = useCallback(
    (key: string) =>
      setExpanded((open) => {
        const next = new Set(open);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    []
  );

  // The figures of another question, until this one's land.
  const stale = state.query !== query;

  return (
    <div className="w-full space-y-4 p-4 md:p-6">
      <BackLink fallbackHref="/calls" fallbackLabel={t('back')} />
      <ReportToolbar
        params={params}
        controls={controls}
        today={matrix?.range.today ?? firstDay}
        timeZone={matrix?.range.timeZone ?? DEFAULT_TIME_ZONE}
        at={matrix && !stale ? at : null}
        loading={loading || !query}
        refreshFailed={!!error}
        hideEmpty={hideEmpty}
        onHideEmpty={hideEmptyStore.set}
        onChange={writeReportParams}
        onSearch={onSearch}
        onRefresh={refresh}
        actions={
          <>
            {matrix && view && (
              <ExportCsvButton
                matrix={matrix}
                view={view}
                params={params}
                disabled={stale}
              />
            )}
            {matrix && view && (
              <Button variant="outline" disabled={stale} onClick={print}>
                <Printer className="size-4" aria-hidden />
                <span className="max-sm:sr-only">{t('toolbar.print')}</span>
              </Button>
            )}
          </>
        }
      />
      {params.tab === 'analysis' ? (
        <CallStatsReport embedded />
      ) : !query ? (
        <ReportNotice title={t('state.pickDays')} />
      ) : matrix && view ? (
        <div
          inert={stale}
          aria-busy={stale}
          className={cn('transition-opacity', stale && 'opacity-50')}
        >
          <ReportBody
            matrix={matrix}
            view={view}
            params={params}
            nowHour={nowHour}
            onSlot={setSlot}
            onSort={onSort}
            expanded={expanded}
            onToggle={onToggle}
            hideEmpty={hideEmpty}
            onShowHidden={onShowHidden}
            onClear={onClear}
            onTeam={onTeam}
          />
        </div>
      ) : error && !stale && !loading ? (
        <ReportError error={error} onRetry={refresh} />
      ) : (
        <ReportSkeleton />
      )}
      {matrix && <SlotSheet slot={slot} matrix={matrix} onClose={closeSlot} />}
      {printing && !stale && matrix && view && params.tab !== 'analysis' && (
        <ReportPrint
          matrix={matrix}
          view={view}
          params={params}
          nowHour={nowHour}
          expanded={expanded}
        />
      )}
    </div>
  );
}
