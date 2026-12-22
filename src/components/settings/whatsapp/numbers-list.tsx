'use client';

import { ChevronRight, Star, TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { formatPhoneDisplay } from '@/lib/contacts/phone-format';
import { cn } from '@/lib/utils';
import { channelDisplayName } from '@/lib/whatsapp/channel-management';
import {
  limitLevel,
  numberPhone,
  numberState,
  statusSince,
  todayOf,
  type NumberRow,
} from '@/lib/whatsapp/number-overview';

import { isPlainClick } from '../settings-nav';
import { useAccessText } from './access-card';
import { NumberNote } from './number-note';
import { LimitMeter, Panel, StatusPill, numberHref, useWhen } from './parts';
import type { NumberHub } from './use-number-hub';

/**
 * Side by side when the card is wide enough, stacked below that. The
 * status column is as wide as its longest word, in every language.
 */
const COLUMNS =
  '@3xl:grid-cols-[minmax(0,1.4fr)_10rem_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1.1fr)_1rem]';

/**
 * Every company number, one line each, with the admins' note on it; a click
 * on the line opens the number's own page.
 */
export function NumbersList({
  hub,
  numbers,
  onOpen,
}: {
  hub: NumberHub;
  numbers: readonly NumberRow[];
  onOpen: (id: string) => void;
}) {
  const t = useTranslations('Settings.waHub.list');
  return (
    <div>
      <h3
        id="wa-hub-company"
        className="text-foreground mb-2 text-sm font-semibold"
      >
        {t('company')}
      </h3>
      {hub.shared ? (
        <p className="text-muted-foreground -mt-1 mb-2 text-sm">
          {t('shared')}
        </p>
      ) : null}
      <Panel labelledBy="wa-hub-company" className="@container overflow-hidden">
        {/* Every line repeats these names for a screen reader. */}
        <div
          aria-hidden
          className={cn(
            'border-border text-muted-foreground hidden gap-4 border-b px-4 py-2 text-xs font-medium @3xl:grid',
            COLUMNS
          )}
        >
          <span>{t('number')}</span>
          <span>{t('status')}</span>
          <span>{t('messages')}</span>
          <span>{t('newChats')}</span>
          <span>{t('who')}</span>
        </div>
        <ul className="divide-border divide-y">
          {numbers.map((row) => (
            <NumberLine key={row.id} row={row} hub={hub} onOpen={onOpen} />
          ))}
        </ul>
      </Panel>
    </div>
  );
}

function NumberLine({
  row,
  hub,
  onOpen,
}: {
  row: NumberRow;
  hub: NumberHub;
  onOpen: (id: string) => void;
}) {
  const t = useTranslations('Settings.waHub');
  const when = useWhen();
  const access = useAccessText(row, hub);

  const check = hub.checks[row.id];
  const state = numberState(row, check);
  const since = statusSince(row, check);
  const phone = numberPhone(row, check);
  const today = todayOf(hub.report, row.id);
  const level = today ? limitLevel(today) : 'fine';

  return (
    <li className="has-[>a:hover]:bg-card-2 has-[>a:focus-visible]:bg-card-2 transition-colors">
      <a
        href={numberHref(row.id)}
        data-number={row.id}
        onClick={(e) => {
          if (!isPlainClick(e)) return;
          e.preventDefault();
          onOpen(row.id);
        }}
        className={cn(
          'group hover:bg-card-2 focus-visible:bg-card-2 focus-visible:ring-ring/50 relative grid grid-cols-2 gap-x-4 gap-y-3 px-4 pt-3.5 pb-1.5 transition-colors outline-none focus-visible:ring-3 focus-visible:ring-inset @3xl:items-center',
          COLUMNS
        )}
      >
        <span className="col-span-2 min-w-0 pe-6 @3xl:col-span-1 @3xl:pe-0">
          <span className="flex min-w-0 items-center gap-2">
            <span className="text-foreground line-clamp-2 text-sm font-semibold break-words">
              {channelDisplayName(row)}
            </span>
            {row.is_primary && !hub.shared ? <DefaultBadge /> : null}
          </span>
          {phone ? (
            <span className="text-muted-foreground mt-0.5 block text-xs">
              <bdi dir="ltr" className="tabular-nums">
                {formatPhoneDisplay(phone)}
              </bdi>
            </span>
          ) : null}
          {/* Linked phones are the rule here; the official one is not. */}
          {row.provider === 'meta' || !phone ? (
            <span className="text-muted-foreground mt-0.5 block text-xs">
              {t(`kind.${row.provider}`)}
            </span>
          ) : null}
        </span>

        <span className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 @3xl:col-span-1 @3xl:block">
          <span className="sr-only">{t('list.status')}: </span>
          <StatusPill state={state} />
          {since ? (
            <span className="text-muted-foreground text-xs @3xl:mt-1 @3xl:block @3xl:ps-0.5">
              {t('since', { when: when.short(since) })}
            </span>
          ) : null}
        </span>

        <Cell label={t('list.messages')}>
          {hub.extrasLoading ? (
            <Waiting />
          ) : today ? (
            <span className="text-foreground block text-sm tabular-nums">
              {t('inOut', { received: today.received, sent: today.sent })}
            </span>
          ) : (
            <None />
          )}
        </Cell>

        <Cell label={t('list.newChats')}>
          {hub.extrasLoading ? (
            <Waiting />
          ) : today ? (
            <span className="block">
              <span className="text-foreground flex items-center gap-1.5 text-sm tabular-nums">
                {level !== 'fine' ? (
                  <TriangleAlert
                    aria-hidden
                    className={cn(
                      'size-3.5 shrink-0',
                      level === 'reached' ? 'text-destructive' : 'text-warning'
                    )}
                  />
                ) : null}
                {today.limit === null
                  ? today.newChats
                  : t('ofLimit', { count: today.newChats, limit: today.limit })}
              </span>
              <LimitMeter today={today} className="mt-1.5 max-w-32" />
            </span>
          ) : (
            <None />
          )}
        </Cell>

        <span className="col-span-2 min-w-0 @3xl:col-span-1">
          <CellLabel>{t('list.who')}</CellLabel>
          <span
            className={cn(
              'block truncate text-sm',
              access.warn ? 'text-warning' : 'text-foreground'
            )}
          >
            {access.short}
          </span>
          {access.names ? (
            <span className="text-muted-foreground block truncate text-xs">
              {access.names}
            </span>
          ) : null}
        </span>

        <ChevronRight
          aria-hidden
          className="text-muted-foreground absolute end-4 top-4 size-4 transition-transform group-hover:translate-x-0.5 @3xl:static rtl:rotate-180 rtl:group-hover:-translate-x-0.5"
        />
      </a>
      {/* Under the link, not in it: the note has a button of its own. */}
      <div className="px-4 pb-2.5">
        <NumberNote
          name={channelDisplayName(row)}
          note={row.note}
          onSave={async (note) => (await hub.patch(row, { note })) === 'saved'}
        />
      </div>
    </li>
  );
}

export function DefaultBadge() {
  const t = useTranslations('Settings.numbers');
  return (
    <span className="bg-primary-soft text-primary inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium">
      <Star aria-hidden className="size-3" />
      {t('default')}
    </span>
  );
}

/** The column's name, where the columns are not in sight. */
function CellLabel({ children }: { children: string }) {
  return (
    <span className="text-muted-foreground mb-0.5 block text-xs @3xl:sr-only">
      {children}
      <span className="sr-only">: </span>
    </span>
  );
}

function Cell({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <span className="min-w-0">
      <CellLabel>{label}</CellLabel>
      {children}
    </span>
  );
}

const Waiting = () => (
  <span aria-hidden className="bg-muted block h-4 w-16 animate-pulse rounded" />
);

const None = () => <span className="text-muted-foreground text-sm">–</span>;
