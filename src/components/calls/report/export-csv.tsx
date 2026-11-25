'use client';

import { useTranslations } from 'next-intl';
import { Download } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { buildCsv, csvFileName } from '@/lib/csv/build';
import type { CallMatrix } from '@/lib/pbx/call-matrix';
import type { CallReportParams } from '@/lib/pbx/call-matrix-params';
import {
  countMetric,
  matrixCsv,
  type MatrixView,
} from '@/lib/pbx/call-matrix-view';
import { zoneDay } from '@/lib/pbx/call-stats-ui';
import { useReportFormat } from './use-report-format';

/** Saves the table as it is shown. */
export function ExportCsvButton({
  matrix,
  view,
  params,
  disabled,
}: {
  matrix: CallMatrix;
  view: MatrixView;
  params: Pick<CallReportParams, 'metric' | 'rows'>;
  disabled: boolean;
}) {
  const t = useTranslations('CallReports');
  const f = useReportFormat(matrix.range);
  const save = () => {
    const { days, timeZone, view: period } = matrix.range;
    const first = days[0];
    const last = days[days.length - 1];
    const { header, rows } = matrixCsv(view, params, {
      name: t(params.rows === 'teams' ? 'table.team' : 'table.person'),
      extension: t('csv.extension'),
      team: t('toolbar.team'),
      noTeam: t('table.noTeam'),
      unnamed: t('table.unnamed'),
      unassigned: t('table.unassigned'),
      total: t('table.total'),
      calls: t('table.columns.made'),
      talkMinutes: t('csv.talkMinutes'),
      rate: t('table.columns.rate'),
      first: t('table.columns.first'),
      last: t('table.columns.last'),
      members: t('table.columns.members'),
      active: t('table.columns.active'),
      metric: t(`metric.${countMetric(params.metric)}`),
      column: f.columnLong,
      // Over several days a time alone does not say which one.
      time: (iso) =>
        first === last
          ? f.time(iso)
          : `${zoneDay(iso, timeZone)} ${f.time(iso)}`,
    });
    const url = URL.createObjectURL(
      new Blob([buildCsv(header, rows)], { type: 'text/csv;charset=utf-8' })
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = csvFileName(
      `call-report-${period}-${first === last ? first : `${first}-to-${last}`}`
    );
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <Button variant="outline" disabled={disabled} onClick={save}>
      <Download aria-hidden />
      <span className="max-sm:sr-only">{t('toolbar.exportCsv')}</span>
    </Button>
  );
}
