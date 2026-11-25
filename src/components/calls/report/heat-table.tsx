'use client';

import { Fragment, memo } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowDown, ArrowUp, ChevronRight } from 'lucide-react';

import type { CallMatrix } from '@/lib/pbx/call-matrix';
import {
  FIXED_SORT_KEYS,
  type CallReportParams,
  type CallSort,
} from '@/lib/pbx/call-matrix-params';
import {
  countMetric,
  formatMinutes,
  hasCalls,
  heatStep,
  metricValue,
  type MatrixColumn,
  type MatrixRow,
  type MatrixView,
} from '@/lib/pbx/call-matrix-view';
import { cn } from '@/lib/utils';
import { heatClass, heatSteps } from './heat-classes';
import { canOpen, cellSlot, rowSlot, type ReportSlot } from './slots';
import { TONE_CLASS, totalKeys, totalText, type TotalKey } from './totals';
import { useReportFormat } from './use-report-format';

const FOCUS =
  'outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset';
const NAME_WIDTH =
  'w-40 min-w-40 max-w-40 sm:w-48 sm:min-w-48 sm:max-w-48 2xl:w-56 2xl:min-w-56 2xl:max-w-56';
/** Sticky cells paint over what scrolls under them: opaque, always. */
const NAME_CELL = cn('sticky start-0 z-10 px-3 py-1 text-start', NAME_WIDTH);

export interface HeatTableProps {
  matrix: CallMatrix;
  view: MatrixView;
  params: Pick<CallReportParams, 'metric' | 'rows' | 'sort'>;
  nowHour: number | null;
  onSlot: (slot: ReportSlot) => void;
  onSort: (sort: CallSort | null) => void;
  /** Group keys opened in the Teams view. */
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  /** On paper: no buttons (a browser repeats no button on the next page). */
  plain?: boolean;
}

/** The report's table, for every period: people or teams by hour or day. */
export const HeatTable = memo(function HeatTable({
  matrix,
  view,
  params: { metric, rows, sort },
  nowHour,
  onSlot,
  onSort,
  expanded,
  onToggle,
  plain = false,
}: HeatTableProps) {
  const t = useTranslations('CallReports');
  const f = useReportFormat(matrix.range);
  const { range } = matrix;
  const teams = rows === 'teams';
  const totals = totalKeys(range.view, rows, metric);
  // Over many days the totals stand before them: after thirty columns
  // nobody sees them.
  const ahead = view.columns.length > 14 ? totals.indexOf('talk') + 1 : 0;
  const lead = totals.slice(0, ahead);
  const tail = totals.slice(ahead);
  const pair = view.cellMode === 'pair';
  const opens = (row: MatrixRow) => !plain && canOpen(row);
  const current = sort ?? { key: metric, dir: 'desc' as const };

  const pickSort = (key: string) => {
    const dir =
      current.key === key
        ? current.dir === 'desc'
          ? 'asc'
          : 'desc'
        : key === 'name'
          ? 'asc'
          : 'desc';
    onSort(key === metric && dir === 'desc' ? null : { key, dir });
  };
  const isNow = (c: MatrixColumn) =>
    c.kind === 'hour'
      ? range.days.length === 1 &&
        range.days[0] === range.today &&
        c.hour === nowHour
      : c.days.some((d) => range.days[d] === range.today);

  const header = (
    key: string,
    label: string,
    title: string,
    className: string,
    over = ''
  ) => {
    const on = current.key === key;
    const Arrow = current.dir === 'desc' ? ArrowDown : ArrowUp;
    const look = cn(
      'flex h-11 w-full flex-col justify-center px-1.5 text-xs leading-tight whitespace-nowrap',
      key === 'name' ? 'items-start px-3' : 'items-center',
      on ? 'text-foreground' : 'text-muted-foreground'
    );
    const content = (
      <>
        {over && <span className="text-[10px] font-normal">{over}</span>}
        <span className="inline-flex items-center gap-0.5 tabular-nums">
          {label}
          {on && <Arrow className="size-3 shrink-0" aria-hidden />}
        </span>
      </>
    );
    return (
      <th
        key={key}
        scope="col"
        aria-sort={
          on ? (current.dir === 'desc' ? 'descending' : 'ascending') : 'none'
        }
        className={cn(
          'bg-card border-border sticky top-0 z-20 border-b p-0 font-medium',
          className
        )}
      >
        {plain ? (
          <div className={look}>{content}</div>
        ) : (
          <button
            type="button"
            title={t('table.sortBy', { column: title })}
            aria-label={t('table.sortBy', { column: title })}
            onClick={() => pickSort(key)}
            className={cn('hover:text-foreground', look, FOCUS)}
          >
            {content}
          </button>
        )}
      </th>
    );
  };

  const heatCell = (row: MatrixRow, c: MatrixColumn, i: number) => {
    const x = row.cells[i];
    const label = f.cellLabel(row, c, x);
    if (!hasCalls(x))
      return c.future ? (
        <td key={c.key} />
      ) : (
        <td
          key={c.key}
          title={label}
          aria-label={label}
          className="text-muted-foreground/50 px-0.5 text-center"
        >
          <span aria-hidden>·</span>
        </td>
      );
    const value = metricValue(x, metric);
    // A row's shade compares with rows of its own kind; a subtotal, the
    // total and the unassigned calls have none.
    const top =
      row.kind === 'person'
        ? view.heatTop
        : row.kind === 'team' && teams
          ? view.teamHeatTop
          : 0;
    const body = (
      <>
        <span className="block font-medium">
          {pair
            ? f.nf(metricValue(x, countMetric(metric)))
            : f.metric(value, metric)}
        </span>
        {pair && (
          <span dir="ltr" className="block text-[10px]">
            {formatMinutes(x.talkSeconds)}
          </span>
        )}
      </>
    );
    const box =
      'text-foreground flex min-h-9 w-full min-w-10 flex-col items-center justify-center rounded px-1 text-xs leading-tight whitespace-nowrap tabular-nums';
    return (
      <td key={c.key} className="p-0.5">
        {opens(row) ? (
          <button
            type="button"
            title={label}
            aria-label={label}
            onClick={() =>
              onSlot(cellSlot(matrix, row, c, f.cellTitle(row, c)))
            }
            className={cn(
              box,
              heatClass(metric, heatStep(value, top)),
              'hover:ring-foreground/30 hover:ring-1 hover:ring-inset',
              FOCUS
            )}
          >
            {body}
          </button>
        ) : (
          <div
            title={label}
            className={cn(box, heatClass(metric, heatStep(value, top)))}
          >
            {body}
          </div>
        )}
      </td>
    );
  };

  const rowName = (row: MatrixRow, groupKey: string | null) => {
    const name = f.rowName(row);
    const open = groupKey !== null && expanded.has(groupKey);
    const sub =
      row.kind === 'person'
        ? row.person?.extension
          ? t('table.extension', { n: row.person.extension })
          : null
        : row.kind === 'team'
          ? [
              row.team?.leaderName &&
                // Isolated: a Latin name would take the number after it.
                t('table.leader', {
                  name: `\u2068${row.team.leaderName}\u2069`,
                }),
              t('table.people', { count: row.members }),
            ]
              .filter(Boolean)
              .join(' · ')
          : null;
    return (
      <div className="flex min-w-0 items-center gap-1">
        {groupKey !== null && !plain && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={t(open ? 'table.collapse' : 'table.expand', { name })}
            onClick={() => onToggle(groupKey)}
            className={cn('hover:bg-muted -ms-1 rounded p-0.5', FOCUS)}
          >
            <ChevronRight
              className={cn(
                'size-4 transition-transform',
                open ? 'rotate-90' : 'rtl:rotate-180'
              )}
              aria-hidden
            />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {opens(row) ? (
              <button
                type="button"
                title={t('table.openPeriod', { name })}
                onClick={() =>
                  onSlot(
                    rowSlot(
                      matrix,
                      row,
                      t('table.slot', { who: name, when: f.period })
                    )
                  )
                }
                className={cn('truncate rounded hover:underline', FOCUS)}
              >
                {name}
              </button>
            ) : (
              <span className="truncate">{name}</span>
            )}
            {row.person?.left && (
              <span
                title={t('table.leftHint')}
                className="bg-muted text-muted-foreground shrink-0 rounded px-1 text-[10px]"
              >
                {t('table.left')}
              </span>
            )}
          </div>
          {sub && (
            <div className="text-muted-foreground truncate text-[11px] font-normal">
              {sub}
            </div>
          )}
        </div>
      </div>
    );
  };

  const totalCell = (
    row: MatrixRow,
    key: TotalKey,
    i: number,
    endsLead = false
  ) => {
    const { text, tone } = totalText(row, key, metric, f, t('table.new'));
    return (
      <td
        key={key}
        dir="ltr"
        className={cn(
          'px-1.5 py-1 text-center text-xs whitespace-nowrap tabular-nums',
          i === 0 && 'border-border border-s',
          endsLead && 'border-border border-e',
          (key === metric || key === 'made') && 'font-medium',
          tone && TONE_CLASS[tone]
        )}
      >
        {text}
      </td>
    );
  };

  const line = (
    row: MatrixRow,
    style: { tr: string; name: string; groupKey?: string | null }
  ) => (
    <tr key={row.key} className={cn('group/row', style.tr)}>
      <th scope="row" className={cn(NAME_CELL, style.name)}>
        {rowName(row, style.groupKey ?? null)}
      </th>
      {lead.map((k, i) => totalCell(row, k, i, i === lead.length - 1))}
      {view.columns.map((c, i) => heatCell(row, c, i))}
      {tail.map((k, i) => totalCell(row, k, i))}
    </tr>
  );
  const person = (row: MatrixRow, indent = false) =>
    line(row, {
      tr: 'hover:[&>td]:bg-muted/40',
      name: cn(
        'bg-card group-hover/row:bg-muted text-sm font-normal',
        indent && 'ps-8'
      ),
    });
  const grouped = !teams && view.groups.length > 1;

  return (
    <div>
      <div className="relative max-h-[75dvh] overflow-auto overscroll-x-contain lg:max-h-[calc(100dvh-8rem)]">
        <table
          data-wide={view.columns.length > 14 || undefined}
          className="w-full border-separate border-spacing-0 text-sm"
        >
          <caption className="sr-only">
            {t('table.caption', {
              metric: t(`metric.${metric}`),
              period: f.period,
            })}
          </caption>
          <thead>
            <tr>
              {header(
                'name',
                t(teams ? 'table.team' : 'table.person'),
                t(teams ? 'table.team' : 'table.person'),
                cn('start-0 z-30', NAME_WIDTH)
              )}
              {lead.map((k, i) =>
                header(
                  k,
                  t(`table.columns.${k}`),
                  t(`table.columns.${k}`),
                  cn(i === 0 && 'border-s', i === lead.length - 1 && 'border-e')
                )
              )}
              {view.columns.map((c) => {
                const [over, label] = f.columnShort(c);
                return header(
                  c.key,
                  label,
                  f.columnLong(c),
                  isNow(c)
                    ? '[&>*]:text-primary border-b-primary border-b-2'
                    : '',
                  over
                );
              })}
              {tail.map((k, i) =>
                header(
                  k,
                  t(`table.columns.${k}`),
                  t(`table.columns.${k}`),
                  i === 0 ? 'border-s' : ''
                )
              )}
            </tr>
          </thead>
          <tbody>
            {view.groups.map((g) => (
              <Fragment key={g.key}>
                {teams &&
                  line(g.subtotal, {
                    tr: '[&>*]:border-border/60 [&>*]:border-b',
                    name: 'bg-card group-hover/row:bg-muted font-medium',
                    groupKey: g.key,
                  })}
                {grouped &&
                  line(g.subtotal, {
                    tr: 'bg-muted/50 font-medium',
                    name: 'bg-muted font-semibold',
                  })}
                {(!teams || expanded.has(g.key)) &&
                  g.rows.map((r) => person(r, teams))}
              </Fragment>
            ))}
            {view.unassigned &&
              line(view.unassigned, {
                tr: 'text-muted-foreground',
                name: 'bg-card font-normal italic',
              })}
          </tbody>
          <tfoot>
            {line(view.total, {
              tr: '[&>*]:bg-card [&>*]:border-border font-semibold [&>*]:sticky [&>*]:bottom-0 [&>*]:border-t',
              name: 'z-20 font-semibold',
            })}
          </tfoot>
        </table>
      </div>
      <div className="text-muted-foreground border-border flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t px-3 py-2 text-xs">
        <span>
          {t(
            range.bucket === 'hour' ? 'table.startNote' : 'table.startNoteDay'
          )}
        </span>
        <span className="flex items-center gap-1">
          {t(`metric.${metric}`)}: {t('table.less')}
          {heatSteps(metric).map((s) => (
            <span key={s} className={cn('size-3 rounded-sm', s)} aria-hidden />
          ))}
          {t('table.more')}
        </span>
      </div>
    </div>
  );
});

/** A sort which names a column of one period says nothing in another. */
export const keepSort = (s: CallSort | null) =>
  s && (FIXED_SORT_KEYS as readonly string[]).includes(s.key) ? s : null;
