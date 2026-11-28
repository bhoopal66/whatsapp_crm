'use client';

import { useTranslations } from 'next-intl';

import type { CallMatrix } from '@/lib/pbx/call-matrix';
import type { CallReportParams } from '@/lib/pbx/call-matrix-params';
import type { MatrixView } from '@/lib/pbx/call-matrix-view';
import { HeatTable } from './heat-table';
import { PrintTable } from './print-table';
import { useReportFormat } from './use-report-format';

const nothing = () => {};

/** The table on the screen, on paper: nothing else of the page prints. */
export function ReportPrint({
  matrix,
  view,
  params,
  nowHour,
  expanded,
}: {
  matrix: CallMatrix;
  view: MatrixView;
  params: CallReportParams;
  nowHour: number | null;
  expanded: ReadonlySet<string>;
}) {
  const t = useTranslations('CallReports');
  const f = useReportFormat(matrix.range);
  return (
    <PrintTable
      title={t('print.title')}
      subtitle={`${f.period} · ${matrix.range.timeZone}`}
    >
      <HeatTable
        matrix={matrix}
        view={view}
        params={params}
        nowHour={nowHour}
        onSlot={nothing}
        onSort={nothing}
        expanded={expanded}
        onToggle={nothing}
        plain
      />
    </PrintTable>
  );
}
