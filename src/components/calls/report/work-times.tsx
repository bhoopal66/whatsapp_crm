'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowDown, ArrowUp, Download } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { buildCsv, csvFileName } from '@/lib/csv/build';
import type { CallMatrix, CallMatrixPerson } from '@/lib/pbx/call-matrix';
import { formatMinutes } from '@/lib/pbx/call-matrix-view';
import {
  daysAfter,
  nextWorkTimesSort,
  workTimesCsv,
  workTimesRows,
  WORK_TIMES_SORT,
  type CallWorkDay,
  type WorkTimesRow,
  type WorkTimesSortKey,
} from '@/lib/pbx/call-work-times';
import { cn } from '@/lib/utils';
import { useReportFormat } from './use-report-format';

const FOCUS =
  'outline-none focus-visible:ring-2 focus-visible:ring-ring rounded';
/** Sticky cells paint over what scrolls under them: opaque, always. */
const HEAD =
  'bg-card text-muted-foreground border-border sticky top-0 z-20 border-b px-2 py-2 text-xs font-medium whitespace-nowrap';
const NAME_WIDTH =
  'w-40 min-w-40 max-w-40 sm:w-48 sm:min-w-48 sm:max-w-48 2xl:w-56 2xl:min-w-56 2xl:max-w-56';
const NAME = cn(
  'bg-card sticky start-0 z-10 px-3 py-1.5 text-start',
  NAME_WIDTH
);
const LINE = 'border-border border-b';
/** Over several days: the summary columns stay narrow, the days share the rest. */
const SUMMARY = 'w-24';
const TIME = cn(LINE, 'px-2 py-1.5 text-center whitespace-nowrap tabular-nums');

export interface WorkTimesProps {
  matrix: CallMatrix;
  /** Everyone the team filter and the search keep, calls or not. */
  people: readonly CallMatrixPerson[];
  /** Leave out the people who took part in no call. */
  hideEmpty: boolean;
  onShowHidden: () => void;
}

/**
 * First and last calls (migration 397): when each person started and
 * finished, read from the calls they placed or answered, internal ones
 * too. One day is a table; several days are a grid of days with each
 * person's usual times before it.
 */
export function WorkTimes({
  matrix,
  people,
  hideEmpty,
  onShowHidden,
}: WorkTimesProps) {
  const t = useTranslations('CallReports');
  const f = useReportFormat(matrix.range);
  const [sort, setSort] = useState(WORK_TIMES_SORT);
  const times = matrix.workTimes;
  const { range } = matrix;
  const rows = useMemo(
    () => (times ? workTimesRows(people, times, range, sort) : []),
    [people, times, range, sort]
  );
  const teams = useMemo(
    () => new Map(matrix.teams.map((team) => [team.id, team.name])),
    [matrix.teams]
  );

  // An answer from before the section existed: nothing to say.
  if (times === undefined && matrix.workTimesError === undefined) return null;

  const shown = hideEmpty ? rows.filter((r) => r.active > 0) : rows;
  const hidden = rows.length - shown.length;
  const single = range.days.length === 1;
  const nameOf = (p: CallMatrixPerson) => p.name ?? t('table.unnamed');

  const save = () => {
    const first = range.days[0];
    const last = range.days[range.days.length - 1];
    const { header, rows: lines } = workTimesCsv(shown, range, {
      person: t('table.person'),
      extension: t('csv.extension'),
      team: t('toolbar.team'),
      day: t('workTimes.day'),
      first: t('workTimes.first'),
      last: t('workTimes.last'),
      finished: t('workTimes.finished'),
      calls: t('workTimes.calls'),
      internal: t('workTimes.internalCalls'),
      unnamed: t('table.unnamed'),
      teamName: (id) => (id ? (teams.get(id) ?? '') : ''),
      time: f.time,
    });
    const url = URL.createObjectURL(
      new Blob([buildCsv(header, lines)], { type: 'text/csv;charset=utf-8' })
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = csvFileName(
      `first-and-last-calls-${first === last ? first : `${first}-to-${last}`}`
    );
    a.click();
    URL.revokeObjectURL(url);
  };

  const sortHead = (
    key: WorkTimesSortKey,
    label: string,
    className: string,
    hint?: string
  ) => {
    const on = sort.key === key;
    const Arrow = sort.desc ? ArrowDown : ArrowUp;
    return (
      <th
        scope="col"
        aria-sort={on ? (sort.desc ? 'descending' : 'ascending') : 'none'}
        className={className}
      >
        <button
          type="button"
          onClick={() => setSort((now) => nextWorkTimesSort(now, key))}
          title={hint ?? t('table.sortBy', { column: label })}
          aria-label={t('table.sortBy', { column: label })}
          className={cn(
            'hover:text-foreground inline-flex items-center gap-1',
            on && 'text-foreground',
            FOCUS
          )}
        >
          {label}
          {on && <Arrow className="size-3 shrink-0" aria-hidden />}
        </button>
      </th>
    );
  };

  const nameCell = (p: CallMatrixPerson) => {
    const sub = [
      p.extension ? t('table.extension', { n: p.extension }) : null,
      p.teamId ? (teams.get(p.teamId) ?? null) : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return (
      <th scope="row" className={cn(NAME, LINE)}>
        <span className="flex min-w-0 items-center gap-1.5">
          <span title={nameOf(p)} className="truncate font-medium">
            {nameOf(p)}
          </span>
          {p.left && (
            <span
              title={t('table.leftHint')}
              className="bg-muted text-muted-foreground shrink-0 rounded px-1 text-[10px] font-normal"
            >
              {t('table.left')}
            </span>
          )}
        </span>
        {sub && (
          <span className="text-muted-foreground block truncate text-[11px] font-normal">
            {sub}
          </span>
        )}
      </th>
    );
  };

  const callCount = (d: CallWorkDay) => (
    <>
      {f.nf(d.calls)}
      {d.internal > 0 && (
        <span className="text-muted-foreground ms-1 text-xs font-normal">
          ({t('workTimes.internal', { count: d.internal })})
        </span>
      )}
    </>
  );

  /** A call that ran past midnight: how many days later it ended. */
  const later = (d: CallWorkDay) => {
    const days = daysAfter(d.day, d.lastEnd, range.timeZone);
    return days > 0 ? `+${f.nf(days)}` : null;
  };

  /** One day: every time of that day on a line. */
  const dayLine = (row: WorkTimesRow) => {
    const d = row.days.get(range.days[0]);
    return (
      <tr key={row.person.userId}>
        {nameCell(row.person)}
        {d ? (
          <>
            <td dir="ltr" className={cn(TIME, 'font-medium')}>
              {f.time(d.firstAt)}
            </td>
            <td dir="ltr" className={cn(TIME, 'font-medium')}>
              {f.time(d.lastAt)}
            </td>
            <td dir="ltr" className={TIME}>
              {f.time(d.lastEnd)}
              {later(d) && (
                <span
                  title={t('workTimes.endedLater')}
                  className="text-muted-foreground ms-0.5 align-top text-[10px]"
                >
                  {later(d)}
                </span>
              )}
            </td>
            <td dir="ltr" className={TIME}>
              {formatMinutes(
                (Date.parse(d.lastEnd) - Date.parse(d.firstAt)) / 1000
              )}
            </td>
            <td className={TIME}>{callCount(d)}</td>
          </>
        ) : (
          <td
            colSpan={5}
            className={cn(
              LINE,
              'text-muted-foreground px-4 py-1.5 text-start text-xs'
            )}
          >
            {t('workTimes.noCalls')}
          </td>
        )}
      </tr>
    );
  };

  /** Several days: the usual times, then first over last for each day. */
  const gridLine = (row: WorkTimesRow) => (
    <tr key={row.person.userId}>
      {nameCell(row.person)}
      <td dir="ltr" className={cn(TIME, 'font-medium')}>
        {f.clock(row.usualFirst)}
      </td>
      <td dir="ltr" className={cn(TIME, 'font-medium')}>
        {f.clock(row.usualLast)}
      </td>
      <td className={cn(TIME, 'border-e')}>
        {row.active ? f.nf(row.active) : '—'}
      </td>
      {range.days.map((day) => {
        const d = row.days.get(day);
        // A day still to come is neither a call nor an absence.
        if (!d && day > range.today) return <td key={day} className={LINE} />;
        const label = d
          ? t('workTimes.cell', {
              who: nameOf(row.person),
              day: f.dayLong(day),
              first: f.time(d.firstAt),
              last: f.time(d.lastAt),
              end: later(d)
                ? `${f.time(d.lastEnd)} (${later(d)})`
                : f.time(d.lastEnd),
              calls: d.calls,
            })
          : t('workTimes.emptyCell', {
              who: nameOf(row.person),
              day: f.dayLong(day),
            });
        return (
          <td
            key={day}
            title={label}
            className={cn(LINE, 'px-1 py-1 text-center')}
          >
            <span className="sr-only">{label}</span>
            {d ? (
              <span
                aria-hidden
                dir="ltr"
                className="block text-[11px] leading-tight whitespace-nowrap tabular-nums"
              >
                <span className="block font-medium">{f.time(d.firstAt)}</span>
                <span className="text-muted-foreground block">
                  {f.time(d.lastAt)}
                </span>
              </span>
            ) : (
              <span aria-hidden className="text-muted-foreground/50">
                –
              </span>
            )}
          </td>
        );
      })}
    </tr>
  );

  const corner = cn(HEAD, 'start-0 z-30 px-3 text-start', NAME_WIDTH);
  return (
    <section className="border-border bg-card overflow-hidden rounded-xl border">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{t('workTimes.title')}</h3>
          <p className="text-muted-foreground mt-0.5 max-w-3xl text-xs">
            {t('workTimes.hint')}
          </p>
        </div>
        {times && shown.length > 0 && (
          <Button variant="outline" size="sm" onClick={save}>
            <Download aria-hidden />
            {t('workTimes.exportCsv')}
          </Button>
        )}
      </div>
      {!times ? (
        <p
          role="status"
          className="text-muted-foreground border-border border-t px-4 py-6 text-center text-sm"
        >
          {matrix.workTimesError === 'migration'
            ? t('workTimes.migration')
            : t('workTimes.failed')}
        </p>
      ) : shown.length === 0 ? (
        <p
          role="status"
          className="text-muted-foreground border-border border-t px-4 py-6 text-center text-sm"
        >
          {t('workTimes.nobody')}
        </p>
      ) : (
        <div className="border-border relative max-h-[70dvh] overflow-auto overscroll-x-contain border-t">
          <table
            className={cn(
              'border-separate border-spacing-0 text-sm',
              single ? 'w-full' : 'min-w-full'
            )}
          >
            <caption className="sr-only">
              {t('workTimes.caption', { period: f.period })}
            </caption>
            <thead>
              <tr>
                {sortHead('name', t('table.person'), corner)}
                {sortHead(
                  'first',
                  single ? t('workTimes.first') : t('workTimes.usualFirst'),
                  single ? HEAD : cn(HEAD, SUMMARY),
                  single ? undefined : t('workTimes.usualHint')
                )}
                {sortHead(
                  'last',
                  single ? t('workTimes.last') : t('workTimes.usualLast'),
                  single ? HEAD : cn(HEAD, SUMMARY),
                  single ? undefined : t('workTimes.usualHint')
                )}
                {single ? (
                  <>
                    <th
                      scope="col"
                      title={t('workTimes.finishedHint')}
                      className={HEAD}
                    >
                      {t('workTimes.finished')}
                    </th>
                    <th
                      scope="col"
                      title={t('workTimes.spanHint')}
                      className={HEAD}
                    >
                      {t('workTimes.span')}
                    </th>
                    <th scope="col" className={HEAD}>
                      {t('workTimes.calls')}
                    </th>
                  </>
                ) : (
                  <>
                    <th scope="col" className={cn(HEAD, SUMMARY, 'border-e')}>
                      {t('workTimes.activeDays')}
                    </th>
                    {range.days.map((day) => {
                      const [weekday, number] = f.dayShort(day);
                      return (
                        <th
                          key={day}
                          scope="col"
                          title={f.dayLong(day)}
                          className={cn(
                            HEAD,
                            'px-1 text-center font-normal',
                            day === range.today && 'text-foreground'
                          )}
                        >
                          <span className="block text-[10px]">{weekday}</span>
                          <span className="block tabular-nums">{number}</span>
                        </th>
                      );
                    })}
                  </>
                )}
              </tr>
            </thead>
            <tbody>{shown.map(single ? dayLine : gridLine)}</tbody>
          </table>
        </div>
      )}
      {times && (hidden > 0 || (!single && shown.length > 0)) && (
        <div className="text-muted-foreground border-border flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t px-4 py-2 text-xs">
          {!single && shown.length > 0 && <span>{t('workTimes.legend')}</span>}
          {hidden > 0 && (
            <span>
              {t('table.hidden', { count: hidden })}
              {' · '}
              <button
                type="button"
                onClick={onShowHidden}
                className={cn('text-primary hover:underline', FOCUS)}
              >
                {t('table.show')}
              </button>
            </span>
          )}
        </div>
      )}
    </section>
  );
}
