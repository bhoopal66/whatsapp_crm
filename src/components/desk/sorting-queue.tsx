'use client';

/**
 * The sorting queue (release/036): the waiting items on the left (stacked
 * on a phone), the one in focus on the right with "Item 2 of 4". J/K or
 * the arrows move, Enter files, R opens reject (see `sortingKeyAction`).
 * A reload after each filing keeps focus on the neighbour.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { EmptyState } from '@/components/dashboard/empty-state';
import { Button } from '@/components/ui/button';
import {
  bankFilterCounts,
  filterByBank,
  moveFocus,
  refocus,
  sortingKeyAction,
  sortingReasonKey,
  type BankFilter,
  type CaseSuggestion,
} from '@/lib/desk/sorting';
import { formatAge } from '@/lib/desk/intake-form';
import { toCaseSuggestions } from '@/lib/desk/judge-ui';
import type { DeskBank, QueueItem } from '@/lib/desk/store';

import { deskApi } from './desk-api';
import { FilePreview, PreviewBeside } from './file-preview';
import { SortPanel, bankLabel, type FiledResult } from './sort-panel';
import { useJudgeSuggestions } from './use-judge-suggestions';

export function SortingQueue({
  banks,
  suggestions = [],
}: {
  banks: readonly DeskBank[];
  /** Jev's case suggestions for the item in focus; empty today. */
  suggestions?: readonly CaseSuggestion[];
}) {
  const t = useTranslations('DeskSorting');
  const td = useTranslations('Desk');
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [denied, setDenied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [filter, setFilter] = useState<BankFilter>(null);
  const [results, setResults] = useState<FiledResult[] | null>(null);
  const itemsRef = useRef<QueueItem[]>([]);
  const focusRef = useRef<string | null>(null);
  useEffect(() => {
    focusRef.current = focusId;
  }, [focusId]);

  const load = useCallback(
    () =>
      deskApi.queue().then((r) => {
        if (r.ok) {
          setFailed(false);
          setDenied(false);
          setFocusId(refocus(itemsRef.current, r.data, focusRef.current));
          itemsRef.current = r.data;
          setItems(r.data);
        } else if (r.code === 'NOT_ALLOWED') {
          setDenied(true);
          setItems([]);
        } else {
          setFailed(true);
          setItems((prev) => prev ?? []);
          toast.error(r.error);
        }
      }),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(
    () => filterByBank(items ?? [], filter),
    [items, filter]
  );
  const counts = useMemo(() => bankFilterCounts(items ?? []), [items]);
  // A filter that left the focus outside the list falls back to the first.
  const index = Math.max(
    0,
    visible.findIndex((i) => i.itemId === focusId)
  );
  const focused = visible[index] ?? null;
  const judge = useJudgeSuggestions(focused?.itemId ?? null);
  const judged =
    judge.status === 'live' ? toCaseSuggestions(judge.suggestions) : [];

  const go = useCallback(
    (delta: 1 | -1) => {
      const n = moveFocus(index, delta, visible.length);
      if (visible[n]) setFocusId(visible[n]!.itemId);
    },
    [index, visible]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const a = sortingKeyAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        targetTag: el?.tagName ?? null,
        editable: el?.isContentEditable ?? false,
      });
      if (a === 'next' || a === 'prev') {
        e.preventDefault();
        go(a === 'next' ? 1 : -1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go]);

  if (denied)
    return (
      <p className="text-muted-foreground text-sm">{td('empty.notSorter')}</p>
    );
  if (items === null)
    return <p className="text-muted-foreground text-sm">{td('loading')}</p>;
  if (failed && items.length === 0)
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <CircleAlert aria-hidden className="text-destructive size-4" />
        <span>{t('loadFailed')}</span>
        <Button size="sm" variant="outline" onClick={() => void load()}>
          {t('retry')}
        </Button>
      </div>
    );

  const summary = results && (
    <div role="status" className="bg-card-2 space-y-1.5 rounded-md p-3 text-sm">
      <p className="font-medium">
        {t('result.title', { count: results.length })}
      </p>
      <ul className="space-y-1">
        {results.map((r) => (
          <li key={r.itemId} className="flex items-start gap-1.5">
            {r.ok ? (
              <CircleCheck aria-hidden className="text-success mt-0.5 size-4" />
            ) : (
              <CircleAlert
                aria-hidden
                className="text-destructive mt-0.5 size-4"
              />
            )}
            <span>
              <span className="font-medium">
                {r.ok ? t('result.ok') : t('result.failed')}
              </span>{' '}
              {r.name ?? t('unnamed')} · {r.text}
            </span>
          </li>
        ))}
      </ul>
      <Button size="sm" variant="ghost" onClick={() => setResults(null)}>
        {t('result.dismiss')}
      </Button>
    </div>
  );

  if (items.length === 0)
    return (
      <div className="space-y-3">
        {summary}
        <EmptyState
          icon={CircleCheck}
          title={t('empty.title')}
          hint={t('empty.hint')}
        />
      </div>
    );

  return (
    <div className="space-y-3">
      {summary}
      <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <section aria-label={t('list.label')} className="min-w-0 space-y-2">
          <div className="flex flex-wrap gap-1.5">
            <FilterChip
              active={filter === null}
              onClick={() => setFilter(null)}
            >
              {t('list.all', { count: items.length })}
            </FilterChip>
            {[...counts.entries()].map(([code, n]) => (
              <FilterChip
                key={code}
                active={filter === code}
                onClick={() => setFilter(filter === code ? null : code)}
              >
                {(code === '' ? td('noBankQueue') : bankLabel(banks, code)) +
                  ` (${n})`}
              </FilterChip>
            ))}
          </div>
          <ul className="max-h-72 space-y-1.5 overflow-y-auto lg:max-h-[70vh]">
            {visible.map((i, n) => (
              <li key={i.itemId}>
                <button
                  type="button"
                  aria-current={i.itemId === focused?.itemId}
                  onClick={() => setFocusId(i.itemId)}
                  className={`w-full min-w-0 rounded-md border px-3 py-2 text-start text-sm ${
                    i.itemId === focused?.itemId
                      ? 'border-primary bg-muted'
                      : 'hover:bg-muted/50'
                  }`}
                >
                  <span className="block truncate font-medium">
                    {n + 1}. {i.originalName ?? t('unnamed')}
                  </span>
                  <span className="text-muted-foreground block text-xs">
                    {bankLabel(banks, i.queueBankCode) ?? td('noBankQueue')} ·{' '}
                    {formatAge(i.ageSeconds)}
                    {i.kind ? ` · ${td(`kind.${i.kind}`)}` : ''}
                  </span>
                  <span className="text-muted-foreground block truncate text-xs">
                    {t(`why.${sortingReasonKey(i.queueReason, i.kind)}`, {
                      name: i.uploaderName ?? t('why.uploader'),
                    })}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section aria-label={t('detail.label')} className="min-w-0 space-y-3">
          {focused ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium" aria-live="polite">
                  {t('detail.position', {
                    n: index + 1,
                    total: visible.length,
                  })}
                </p>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={index === 0}
                    aria-label={t('detail.prev')}
                    onClick={() => go(-1)}
                  >
                    <ChevronLeft aria-hidden className="size-4" />
                    <kbd className="text-xs">K</kbd>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={index >= visible.length - 1}
                    aria-label={t('detail.next')}
                    onClick={() => go(1)}
                  >
                    <kbd className="text-xs">J</kbd>
                    <ChevronRight aria-hidden className="size-4" />
                  </Button>
                </div>
              </div>
              <PreviewBeside
                preview={
                  focused.hasFile && (
                    <FilePreview
                      key={focused.itemId}
                      target={{ type: 'intake', id: focused.itemId }}
                      mime={focused.mime}
                      name={focused.originalName}
                      autoLoad
                    />
                  )
                }
              >
                <SortPanel
                  key={focused.itemId}
                  item={focused}
                  items={items}
                  banks={banks}
                  suggestions={[...suggestions, ...judged]}
                  judge={judge.status === 'live' ? judge.suggestions : null}
                  onDone={(r) => {
                    setResults(r);
                    void load();
                  }}
                />
              </PreviewBeside>
            </>
          ) : (
            <p className="text-muted-foreground text-sm">{t('list.none')}</p>
          )}
        </section>
      </div>
      <p className="text-muted-foreground text-xs">{t('keys')}</p>
    </div>
  );
}

function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={active ? 'default' : 'outline'}
      aria-pressed={active}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}
