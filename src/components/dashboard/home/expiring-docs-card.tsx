'use client';

import Link from 'next/link';
import { FileClock } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { dubaiDay } from '@/lib/case-files/day';
import { docTypeLabel } from '@/lib/desk/doc-types';
import {
  EXPIRING_LIMIT,
  EXPIRY_WINDOW_DAYS,
  daysUntil,
  expiryTone,
  fetchExpiringDocuments,
  type ExpiringDocument,
} from '@/lib/dashboard/home/expiring';
import { cn } from '@/lib/utils';
import { DashboardPanel, PanelEmpty } from './panel';
import { useWidgetData } from './use-widget-data';

const CHIP =
  'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium';

const TONE = {
  expired:
    'bg-destructive-soft text-destructive ring-1 ring-destructive/30 ring-inset',
  soon: 'bg-warning-soft text-warning ring-1 ring-warning/30 ring-inset',
  later: 'bg-muted text-muted-foreground',
} as const;

/**
 * The customer documents on open cases this person may read that have
 * expired or expire within the next EXPIRY_WINDOW_DAYS (migration 440),
 * expired first, each opening its case. Hidden while 440 is not applied.
 */
export function ExpiringDocsCard({
  accountId,
  refreshKey,
  className,
}: {
  accountId: string | null;
  refreshKey: number;
  className?: string;
}) {
  const t = useTranslations('Dashboard.home.expiring');
  const docs = useWidgetData(
    accountId ? `expiring:${accountId}:${refreshKey}` : null,
    fetchExpiringDocuments
  );
  if (docs.data?.unavailable) return null;
  const today = dubaiDay(new Date());

  return (
    <DashboardPanel
      title={t('title')}
      icon={FileClock}
      tone="amber"
      loading={docs.loading && !docs.data}
      error={docs.error && !docs.data}
      onRetry={docs.reload}
      className={className}
    >
      {docs.data && docs.data.rows.length === 0 ? (
        <PanelEmpty
          icon={FileClock}
          title={t('empty')}
          hint={t('emptyHint', { days: EXPIRY_WINDOW_DAYS })}
        />
      ) : docs.data ? (
        <div className="space-y-2">
          <ul className="grid grid-cols-1 gap-1.5 @2xl:grid-cols-2">
            {docs.data.rows.map((row) => (
              <ExpiringRow key={row.fileId} row={row} today={today} />
            ))}
          </ul>
          {docs.data.truncated && (
            <p className="text-muted-foreground text-xs">
              {t('more', { count: EXPIRING_LIMIT })}
            </p>
          )}
        </div>
      ) : null}
    </DashboardPanel>
  );
}

export function ExpiringRow({
  row,
  today,
}: {
  row: ExpiringDocument;
  today: string;
}) {
  const t = useTranslations('Dashboard.home.expiring');
  const days = daysUntil(row.expiresOn, today);
  const tone = expiryTone(days);
  const caseLabel = row.caseNumber ?? row.refNumber;
  return (
    <li className="min-w-0">
      <Link
        href={`/cases/${encodeURIComponent(row.caseId)}`}
        className="bg-card-2 hover:bg-muted flex min-w-0 items-center gap-3 rounded-lg px-3 py-2 transition-colors"
      >
        <div className="min-w-0 flex-1">
          <p className="text-foreground truncate text-sm font-medium">
            {docTypeLabel(row.docKey)}
          </p>
          <p className="text-muted-foreground truncate text-xs">
            {[row.customer ?? t('noCustomer'), caseLabel, row.bankCode]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <span className={cn(CHIP, TONE[tone])}>
          {days < 0
            ? t('expired', { count: -days })
            : days === 0
              ? t('today')
              : t('inDays', { count: days })}
        </span>
      </Link>
    </li>
  );
}
