'use client';

/**
 * "Ready for a next product", under Gone quiet on My worklist (migration
 * 410): customers whose last application was approved a month or more
 * ago and who have nothing open, longest-waiting first. Each row opens
 * the customer's chat (or the customer page when there is no chat); the
 * person decides what to offer. Hidden when there is nobody to show and
 * the load was not cut off, or the read failed (a database without 410
 * shows nothing, not an error).
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { MessageCircle, UserRound } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import {
  approvedDaysAgo,
  nextProductHref,
  type NextProductCustomer,
} from '@/lib/worklist/next-product';
import { mayHaveRows } from '@/lib/worklist/waiting';

export interface NextProductCustomersProps {
  /** null: not read yet, or the read failed (the section is hidden). */
  rows: readonly NextProductCustomer[] | null;
  /** The clock the days are counted against (epoch ms). */
  now: number;
  /**
   * The load hit the cap, so more customers may be waiting. Decided on
   * the whole load: a filter can leave fewer rows, or none.
   */
  capped?: number | null;
}

export function NextProductCustomers({
  rows,
  now,
  capped = null,
}: NextProductCustomersProps) {
  const t = useTranslations('WorklistNextProduct');
  if (rows === null || !mayHaveRows(rows, capped)) return null;

  return (
    <section
      aria-labelledby="worklist-next-product-title"
      className="bg-card rounded-lg border"
      data-testid="worklist-next-product"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b px-4 py-3">
        <h2
          id="worklist-next-product-title"
          className="text-base font-semibold"
        >
          {t('title')}
        </h2>
        {rows.length > 0 && (
          <Badge variant="secondary">
            {t('count', { count: rows.length })}
          </Badge>
        )}
        <p className="text-muted-foreground w-full text-xs">{t('help')}</p>
      </div>
      {rows.length === 0 && capped !== null ? (
        // A filter left none of a list cut off at `capped`.
        <p
          className="text-muted-foreground px-4 py-3 text-sm"
          data-testid="worklist-next-product-capped-empty"
        >
          {t('cappedEmpty', { count: capped })}
        </p>
      ) : (
        <ul aria-label={t('list')} className="divide-y">
          {rows.map((row) => (
            <NextProductRow key={row.contactId} row={row} now={now} />
          ))}
        </ul>
      )}
      {rows.length > 0 && capped !== null && (
        <p className="text-muted-foreground border-t px-4 py-2 text-xs">
          {t('capped', { count: capped })}
        </p>
      )}
    </section>
  );
}

function NextProductRow({
  row,
  now,
}: {
  row: NextProductCustomer;
  now: number;
}) {
  const t = useTranslations('WorklistNextProduct');
  const customer = row.contactName ?? row.contactPhone ?? t('unknownCustomer');
  const details = [row.product, row.bankName].filter(Boolean).join(' · ');

  return (
    <li data-testid="worklist-next-product-row" data-id={row.contactId}>
      <Link
        href={nextProductHref(row)}
        className="hover:bg-muted/50 focus-visible:ring-ring flex flex-col gap-1 px-4 py-3 outline-none focus-visible:ring-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
      >
        <div className="min-w-0">
          <p className="text-primary truncate font-medium">{customer}</p>
          <p className="text-muted-foreground truncate text-sm">
            {details || t('noDetails')}
          </p>
        </div>
        <div className="flex shrink-0 flex-col gap-0.5 sm:items-end">
          <p className="text-sm font-medium whitespace-nowrap">
            {t('approvedAgo', { days: approvedDaysAgo(row, now) })}
          </p>
          <p className="text-primary inline-flex items-center gap-1 text-xs font-medium">
            {row.conversationId ? (
              <MessageCircle className="size-3 shrink-0" aria-hidden />
            ) : (
              <UserRound className="size-3 shrink-0" aria-hidden />
            )}
            {row.conversationId ? t('openChat') : t('openCustomer')}
          </p>
        </div>
      </Link>
    </li>
  );
}
