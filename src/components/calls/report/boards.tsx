'use client';

import { useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import type { CallMatrix, CallMatrixPerson } from '@/lib/pbx/call-matrix';
import {
  formatMinutes,
  type CallBoards as Boards,
} from '@/lib/pbx/call-matrix-view';
import { boardRows, type BoardRow } from '@/lib/pbx/call-report-extras';

const FIRST = 5;

/** Most calls, most talk, and who may need help. Nothing for one's own. */
export function CallBoards({
  boards,
  matrix,
  onPerson,
}: {
  boards: Boards | null;
  matrix: CallMatrix;
  onPerson: (userId: string) => void;
}) {
  const t = useTranslations('CallReportExtras.boards');
  const locale = useLocale();
  const [all, setAll] = useState(false);
  if (!boards || matrix.scope === 'self') return null;
  const rows = boardRows(boards, matrix);
  const n = new Intl.NumberFormat(locale);

  const card = (
    title: string,
    hint: string,
    empty: boolean,
    body: ReactNode
  ) => (
    <section className="border-border bg-card min-w-0 rounded-xl border p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      <p className="text-muted-foreground mb-2 text-xs">{hint}</p>
      {empty ? (
        <p className="text-muted-foreground py-2 text-sm">{t('empty')}</p>
      ) : (
        body
      )}
    </section>
  );
  const row = (
    p: CallMatrixPerson,
    team: string | null,
    sub: string | null,
    rest: ReactNode,
    rank?: number,
    share?: number
  ) => (
    <li key={p.userId}>
      <button
        type="button"
        onClick={() => onPerson(p.userId)}
        className="hover:bg-muted focus-visible:ring-ring flex w-full items-center gap-2.5 rounded-md px-1.5 py-1.5 text-start text-sm outline-none focus-visible:ring-2"
      >
        {rank && (
          <span className="text-muted-foreground w-4 shrink-0 text-end text-xs tabular-nums">
            {rank}
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">
            <bdi>{p.name ?? t('unnamed')}</bdi>
          </span>
          <span className="text-muted-foreground block truncate text-xs">
            {sub ?? ([p.extension, team].filter(Boolean).join(' · ') || '—')}
          </span>
          {share !== undefined && (
            <span
              aria-hidden
              className="bg-muted mt-1 block h-1 overflow-hidden rounded-full"
            >
              <span
                className="bg-primary block h-full rounded-full"
                style={{ width: `${share * 100}%` }}
              />
            </span>
          )}
        </span>
        {rest}
      </button>
    </li>
  );
  const ranked = (list: BoardRow[], value: (v: number) => string) => (
    <ol className="space-y-0.5">
      {list.map((r, i) =>
        row(
          r.person,
          r.team,
          null,
          <span className="shrink-0 font-semibold tabular-nums">
            {value(r.value)}
          </span>,
          i + 1,
          r.share
        )
      )}
    </ol>
  );
  const attention = all ? rows.attention : rows.attention.slice(0, FIRST);

  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {card(
        t('made'),
        t('madeHint'),
        rows.made.length === 0,
        ranked(rows.made, (v) => n.format(v))
      )}
      {card(
        t('talk'),
        t('talkHint'),
        rows.talk.length === 0,
        ranked(rows.talk, formatMinutes)
      )}
      {card(
        t('attention'),
        t('attentionHint'),
        rows.attention.length === 0,
        <>
          <ul className="space-y-0.5">
            {attention.map((r) =>
              row(
                r.person,
                r.team,
                [r.person.extension, r.team].filter(Boolean).join(' · '),
                <span className="text-warning max-w-[50%] shrink-0 text-end text-xs">
                  {r.reason === 'none'
                    ? t('reason.none')
                    : r.reason === 'incomingOnly'
                      ? t('reason.incomingOnly', {
                          count: r.person.figures.inbound,
                        })
                      : t('reason.low', { count: r.person.figures.made })}
                </span>
              )
            )}
          </ul>
          {rows.attention.length > FIRST && (
            <button
              type="button"
              aria-expanded={all}
              onClick={() => setAll(!all)}
              className="text-primary mt-2 text-xs font-medium hover:underline"
            >
              {all
                ? t('showLess')
                : t('showAll', { count: rows.attention.length })}
            </button>
          )}
        </>
      )}
    </div>
  );
}
