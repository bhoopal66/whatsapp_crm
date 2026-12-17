'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { PhoneIncoming, PhoneMissed, PhoneOutgoing } from 'lucide-react';

import { Skeleton } from '@/components/dashboard/skeleton';
import { Button } from '@/components/ui/button';
import { CALL_REPORT_OUTCOMES } from '@/lib/pbx/call-report';
import { listedUserName } from '@/lib/pbx/call-ui';
import type { SlotCall, SlotList } from '@/lib/pbx/call-report-extras';
import { formatDuration } from '@/lib/pbx/call-stats';
import { callTone } from '@/lib/pbx/timeline';
import { cn } from '@/lib/utils';

const knownOutcome = (d: string | null) =>
  CALL_REPORT_OUTCOMES.find((o) => o === d && o !== 'none') ?? null;

/** The calls of a slot, as the Analysis tab's list shows them. */
export function SlotCallList({
  list,
  timeZone,
  oneDay,
  showPerson,
  onMore,
}: {
  list: SlotList;
  timeZone: string;
  /** The clock is enough; longer slots show the day too. */
  oneDay: boolean;
  showPerson: boolean;
  /** Reads on, or again after a failure. */
  onMore: () => void;
}) {
  const t = useTranslations('CallReportExtras.slot');
  const tOutcome = useTranslations('PbxCall.outcomes');
  const tc = useTranslations('PbxCall');
  const locale = useLocale();
  const time = new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(oneDay ? {} : { day: 'numeric', month: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const { status, calls, next, cut } = list;
  const loading = status === 'loading';

  const row = (c: SlotCall) => {
    const missed = callTone(c) === 'missed';
    const answered = !missed && (c.answeredAt || (c.talkSeconds ?? 0) > 0);
    const outbound = c.direction === 'outbound';
    const Icon = missed
      ? PhoneMissed
      : outbound
        ? PhoneOutgoing
        : PhoneIncoming;
    const name = c.contactName || c.remoteNumber || t('unknownNumber');
    const outcome = knownOutcome(c.disposition);
    const result = t(
      missed
        ? 'status.missed'
        : answered
          ? 'status.answered'
          : 'status.unanswered'
    );
    return (
      <li key={c.id} className="flex items-center gap-3 px-4 py-2">
        <Icon
          className={cn(
            'size-4 shrink-0',
            missed ? 'text-destructive' : 'text-muted-foreground'
          )}
          role="img"
          aria-label={t(outbound ? 'outbound' : 'inbound')}
        />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">
            {c.contactId ? (
              <Link
                href={`/contacts/${c.contactId}`}
                className="hover:underline"
              >
                <bdi>{name}</bdi>
              </Link>
            ) : (
              <bdi>{name}</bdi>
            )}
          </p>
          <p className="text-muted-foreground truncate text-xs tabular-nums">
            {time.format(new Date(c.startedAt))}
            {' · '}
            <span className={missed ? 'text-destructive' : undefined}>
              {result}
            </span>
            {outcome && ` · ${tOutcome(outcome)}`}
            {showPerson && ` · ${listedUserName(c, tc('colleague')) ?? '—'}`}
          </p>
        </div>
        <span className="shrink-0 font-medium tabular-nums">
          {formatDuration(c.talkSeconds)}
        </span>
      </li>
    );
  };

  return (
    <section aria-busy={loading}>
      <h3 className="px-4 text-sm font-semibold">{t('calls')}</h3>
      <p className="text-muted-foreground px-4 pb-2 text-xs">{t('byStart')}</p>
      {loading && calls.length === 0 ? (
        <div className="space-y-2 px-4" role="status" aria-label={t('loading')}>
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : calls.length > 0 ? (
        <ul className="divide-border border-border divide-y border-y text-sm">
          {calls.map(row)}
        </ul>
      ) : status === 'ready' && !next ? (
        <p className="text-muted-foreground px-4 py-3 text-sm">{t('empty')}</p>
      ) : null}
      <div className="space-y-2 px-4 py-3 text-center text-sm" role="status">
        {status === 'failed' && (
          <p className="text-destructive">{t('failed')}</p>
        )}
        {status === 'ready' && cut && (
          <p className="text-muted-foreground">
            {t('cut', { count: calls.length })}
          </p>
        )}
        {(status === 'failed' || (next && (!loading || calls.length > 0))) && (
          <Button
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={onMore}
          >
            {t(status === 'failed' ? 'retry' : 'more')}
          </Button>
        )}
      </div>
    </section>
  );
}
