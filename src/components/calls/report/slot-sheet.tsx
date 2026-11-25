'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { Skeleton } from '@/components/dashboard/skeleton';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import type { CallMatrix, CallMatrixPerson } from '@/lib/pbx/call-matrix';
import { formatMinutes } from '@/lib/pbx/call-matrix-view';
import {
  EMPTY_SLOT_LIST,
  hourBars,
  hourLabel,
  slotHours,
  slotLoader,
  statsHourBars,
  type CallPage,
  type HourBar,
  type SlotList,
} from '@/lib/pbx/call-report-extras';
import { formatDuration, type CallStatsHourCell } from '@/lib/pbx/call-stats';
import { cn } from '@/lib/utils';
import { SlotCallList } from './slot-calls';
import type { ReportSlot } from './slots';

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
const fetchPage = async (query: string): Promise<CallPage> => {
  const body = await getJson<Partial<CallPage>>(`/api/pbx/calls?${query}`);
  return { calls: body.calls ?? [], truncated: body.truncated === true };
};

/** One cell, row or column of the report: its figures and its calls. */
export function SlotSheet({
  slot,
  matrix,
  onClose,
}: {
  slot: ReportSlot | null;
  matrix: CallMatrix;
  onClose: () => void;
}) {
  // What it showed stays while it slides out; the popup then unmounts.
  const [shown, setShown] = useState(slot);
  if (slot && slot !== shown) setShown(slot);
  return (
    <Sheet open={!!slot} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl lg:data-[side=right]:max-w-2xl">
        {shown && (
          <SlotBody
            key={[shown.from, shown.to, shown.hours, shown.userIds].join('|')}
            slot={shown}
            matrix={matrix}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

function SlotBody({ slot, matrix }: { slot: ReportSlot; matrix: CallMatrix }) {
  const t = useTranslations('CallReportExtras.slot');
  const { timeZone, days, bucket } = matrix.range;
  const [list, setList] = useState<SlotList>(EMPTY_SLOT_LIST);
  const [loader] = useState(() => slotLoader(fetchPage, setList));
  // The body is mounted anew for each slot (its key), so a refreshed
  // matrix does not read the list again.
  useEffect(() => {
    void loader.load(slot, timeZone);
    return loader.close;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loader, timeZone]);

  const person =
    slot.userIds.length === 1
      ? (matrix.people.find((p) => p.userId === slot.userIds[0]) ?? null)
      : null;
  // Days hold no hours: one person's come from their own figures.
  const asks =
    bucket === 'day' && person
      ? new URLSearchParams({
          period: 'custom',
          from: days[0],
          to: days[days.length - 1],
          tz: timeZone,
          user: person.userId,
        }).toString()
      : null;
  const [asked, setAsked] = useState<HourBar[] | 'failed' | null>(null);
  useEffect(() => {
    if (!asks) return;
    let on = true;
    getJson<{ stats: { byHour: CallStatsHourCell[] } }>(
      `/api/pbx/calls/stats?${asks}`
    )
      .then((b) => on && setAsked(statsHourBars(b.stats.byHour)))
      .catch(() => on && setAsked('failed'));
    return () => {
      on = false;
    };
  }, [asks]);
  const bars = asks ? asked : hourBars(matrix, slot.userIds);

  return (
    <div className="pb-4">
      <SheetHeader className="pe-12">
        <SheetTitle>{slot.title}</SheetTitle>
        <SheetDescription>
          {person
            ? [person.extension, person.name].filter(Boolean).join(' · ')
            : t('people', { count: slot.userIds.length })}
        </SheetDescription>
      </SheetHeader>
      {person && <PersonFigures person={person} matrix={matrix} />}
      {bars === null && asks ? (
        <div className="px-4 pb-4">
          <Skeleton className="h-24 w-full" />
        </div>
      ) : bars === 'failed' ? (
        <p className="text-muted-foreground px-4 pb-4 text-xs">
          {t('hoursFailed')}
        </p>
      ) : (
        bars && <HourPattern bars={bars} marked={slotHours(slot, timeZone)} />
      )}
      <SlotCallList
        list={list}
        timeZone={timeZone}
        oneDay={Date.parse(slot.to) - Date.parse(slot.from) <= 90_000_000}
        showPerson={!person && !slot.self}
        onMore={() => void loader.load(slot, timeZone, list)}
      />
    </div>
  );
}

export function PersonFigures({
  person,
  matrix,
}: {
  person: CallMatrixPerson;
  matrix: CallMatrix;
}) {
  const t = useTranslations('CallReportExtras.slot');
  const locale = useLocale();
  const { timeZone, days } = matrix.range;
  const time = new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(days.length > 1 ? { day: 'numeric', month: 'short' } : {}),
    hour: '2-digit',
    minute: '2-digit',
  });
  const n = new Intl.NumberFormat(locale);
  const at = (iso: string | null) => (iso ? time.format(new Date(iso)) : '—');
  const f = person.figures;
  const figures: [string, string][] = [
    [t('figure.made'), n.format(f.made)],
    [t('figure.connected'), n.format(f.connected)],
    [t('figure.inbound'), n.format(f.inbound)],
    [t('figure.missed'), n.format(f.missed)],
    [t('figure.talk'), formatDuration(f.talkSeconds)],
    [
      t('figure.average'),
      formatDuration(f.talkCalls > 0 ? f.talkSeconds / f.talkCalls : null),
    ],
    [t('figure.longest'), formatDuration(f.longestSeconds || null)],
    [t('figure.numbers'), n.format(f.uniqueNumbers)],
    [t('figure.first'), at(f.firstAt)],
    [t('figure.last'), at(f.lastAt)],
  ];
  return (
    <section className="px-4 pb-4">
      <h3 className="mb-2 text-sm font-semibold">{t('period')}</h3>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {figures.map(([label, value]) => (
          <div key={label} className="bg-card-2 rounded-md px-2.5 py-1.5">
            <dt className="text-muted-foreground text-xs">{label}</dt>
            <dd className="text-sm font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** A bar an hour; the slot's own hours stand out. */
export function HourPattern({
  bars,
  marked,
}: {
  bars: HourBar[];
  marked: number[];
}) {
  const t = useTranslations('CallReportExtras.slot');
  const max = Math.max(1, ...bars.map((b) => b.calls));
  return (
    <section className="px-4 pb-4">
      <h3 className="mb-2 text-sm font-semibold">{t('hours')}</h3>
      <ol className="flex h-20 items-end gap-px">
        {bars.map((b) => {
          const label = t('hourBar', {
            hour: hourLabel(b.hour),
            count: b.calls,
            talk: formatMinutes(b.talkSeconds),
          });
          return (
            <li key={b.hour} title={label} className="flex h-full flex-1">
              <span className="sr-only">{label}</span>
              <span
                aria-hidden
                style={{ height: `${Math.max(3, (b.calls / max) * 100)}%` }}
                className={cn(
                  'w-full self-end rounded-t-xs',
                  b.calls === 0
                    ? 'bg-border'
                    : marked.length === 0 || marked.includes(b.hour)
                      ? 'bg-primary'
                      : 'bg-primary/35'
                )}
              />
            </li>
          );
        })}
      </ol>
      <div
        aria-hidden
        className="text-muted-foreground mt-1 flex text-xs tabular-nums"
      >
        {[0, 6, 12, 18].map((h) => (
          <span key={h} className="flex-1">
            {hourLabel(h)}
          </span>
        ))}
      </div>
    </section>
  );
}
