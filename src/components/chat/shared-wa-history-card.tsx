'use client';

import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { History, Lock } from 'lucide-react';

import type { SharedWaHistoryCard } from '@/lib/chat';
import { sharedWaHistoryCardView } from '@/lib/chat/share';

/**
 * A customer's imported WhatsApp history shared into chat (401), read
 * live: the name, counts and date range for someone who may see the
 * customer now, and only "History shared" for anyone else.
 */
export function SharedWaHistoryCardBox({
  card,
}: {
  card: SharedWaHistoryCard;
}) {
  const t = useTranslations('Chat.waHistoryCard');
  const locale = useLocale();
  const view = sharedWaHistoryCardView(card);

  const shell = (body: React.ReactNode) => (
    <div className="bg-card mt-1.5 max-w-[730px] overflow-hidden rounded-xl border">
      <div className="bg-muted/50 flex items-center gap-2 border-b px-3 py-1.5 text-xs">
        <History className="text-primary size-3.5" aria-hidden />
        <span className="text-muted-foreground flex-1">{t('header')}</span>
      </div>
      {body}
    </div>
  );

  if (!view.access)
    return shell(
      <p className="text-muted-foreground flex items-center gap-2 px-3 py-2.5 text-sm">
        <Lock className="size-3.5 shrink-0" aria-hidden />
        {t('noAccess')}
      </p>
    );

  const day = (iso: string) =>
    new Date(iso).toLocaleDateString(locale, { dateStyle: 'medium' });
  const range =
    view.from && view.to
      ? t('range', { from: day(view.from), to: day(view.to) })
      : null;
  return shell(
    <div className="space-y-1.5 px-3 py-2.5">
      <Link
        href={view.href}
        className="block truncate font-bold hover:underline"
      >
        {view.name ?? t('unnamed')}
      </Link>
      <p className="text-muted-foreground text-xs">
        {[
          t('messages', { count: view.messageCount }),
          t('media', { count: view.mediaCount }),
          range,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <Link
        href={view.href}
        className="text-primary inline-block text-xs font-semibold hover:underline"
      >
        {t('openHistory')}
      </Link>
    </div>
  );
}
