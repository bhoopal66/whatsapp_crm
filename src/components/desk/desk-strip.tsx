'use client';

/**
 * The desk strip (spec 8.3): how long the oldest unsorted upload in the
 * viewer's bank queue(s) has waited. It reads the figure the desk head
 * already loads (`/api/desk/worklist`, queue.oldestSeconds), so it costs
 * no call of its own. The live list of recent desk events is not built:
 * `intake_item_events` has no grants and no listing function, so it
 * needs a new SQL function.
 */
import { useTranslations } from 'next-intl';
import { Clock } from 'lucide-react';

import { stripAge } from '@/lib/desk/strip';

export function DeskStrip({
  waiting,
  oldestSeconds,
}: {
  waiting: number;
  oldestSeconds: number | null;
}) {
  const t = useTranslations('DeskStrip');
  const age = stripAge(oldestSeconds);
  if (waiting <= 0 || !age) return null;
  return (
    <p
      role="status"
      className="bg-card text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-3 py-2 text-xs"
    >
      <Clock className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="text-foreground font-medium">
        {t('oldest', { unit: age.unit, n: age.n })}
      </span>
      <span>{t('waiting', { count: waiting })}</span>
    </p>
  );
}
