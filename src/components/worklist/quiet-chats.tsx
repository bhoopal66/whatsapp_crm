'use client';

/**
 * "Gone quiet", under the waiting customers on My worklist (migration
 * 380): chats where we wrote last and the customer has not answered for
 * two days to a month, most recently quiet first. Each row opens the
 * chat with the Assistant asked to draft a message that restarts it;
 * the person reads, edits and sends it. A chat whose customer never
 * wrote says so in words. Hidden until the first good read (a database
 * without 380 shows nothing rather than an error).
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { MessageCircleDashed, RotateCcw, UserRoundX } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { quietChatHref, quietFor, type QuietChat } from '@/lib/worklist/quiet';

export interface QuietChatsProps {
  /** null: not read yet, or the read failed (the section is hidden). */
  rows: readonly QuietChat[] | null;
  nameOf: (userId: string) => string | null;
  /** The clock the quiet time is measured against (epoch ms). */
  now: number;
  /**
   * The load hit the cap, so older chats may be missing. Decided on the
   * whole load: a filter can leave fewer rows, or none.
   */
  capped?: number | null;
}

export function QuietChats({
  rows,
  nameOf,
  now,
  capped = null,
}: QuietChatsProps) {
  const t = useTranslations('WorklistQuiet');
  if (rows === null) return null;

  return (
    <section
      aria-labelledby="worklist-quiet-title"
      className="bg-card rounded-lg border"
      data-testid="worklist-quiet"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b px-4 py-3">
        <h2 id="worklist-quiet-title" className="text-base font-semibold">
          {t('title')}
        </h2>
        {rows.length > 0 && (
          <Badge variant="secondary">
            {t('count', { count: rows.length })}
          </Badge>
        )}
        <p className="text-muted-foreground w-full text-xs">{t('help')}</p>
      </div>
      {rows.length === 0 ? (
        <p className="text-muted-foreground flex items-center gap-2 px-4 py-3 text-sm">
          <MessageCircleDashed className="size-4 shrink-0" aria-hidden />
          {/* A filter left none of a list cut off at `capped`: not "none
              have gone quiet", which may be false past the cut. */}
          {capped !== null ? t('cappedEmpty', { count: capped }) : t('empty')}
        </p>
      ) : (
        <ul aria-label={t('list')} className="divide-y">
          {rows.map((row) => (
            <QuietRow
              key={row.conversationId}
              row={row}
              nameOf={nameOf}
              now={now}
            />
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

function QuietRow({
  row,
  nameOf,
  now,
}: {
  row: QuietChat;
  nameOf: (userId: string) => string | null;
  now: number;
}) {
  const t = useTranslations('WorklistQuiet');
  const quiet = quietFor(row, now);
  const customer = row.contactName ?? row.contactPhone ?? t('unknownCustomer');

  return (
    <li data-testid="worklist-quiet-row" data-id={row.conversationId}>
      <Link
        href={quietChatHref(row.conversationId)}
        className="hover:bg-muted/50 focus-visible:ring-ring flex flex-col gap-1 px-4 py-3 outline-none focus-visible:ring-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
      >
        <div className="min-w-0">
          <p className="text-primary truncate font-medium">{customer}</p>
          {row.unassigned ? (
            <p className="text-muted-foreground inline-flex items-center gap-1 text-sm">
              <UserRoundX className="size-3.5 shrink-0" aria-hidden />
              {t('unassigned')}
            </p>
          ) : (
            <p className="text-muted-foreground truncate text-sm">
              {(row.assignedAgentId && nameOf(row.assignedAgentId)) ??
                t('unknownPerson')}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-col gap-0.5 sm:items-end">
          <p className="text-sm font-medium whitespace-nowrap">
            {row.customerEverWrote
              ? t('quiet', { unit: quiet.unit, n: quiet.n })
              : t('neverReplied', { unit: quiet.unit, n: quiet.n })}
          </p>
          <p className="text-primary inline-flex items-center gap-1 text-xs font-medium">
            <RotateCcw className="size-3 shrink-0" aria-hidden />
            {t('restart')}
          </p>
        </div>
      </Link>
    </li>
  );
}
