'use client';

/**
 * The desk strip (spec 8.3): how long the oldest unsorted upload in the
 * viewer's bank queue(s) has waited. It reads the figure the desk head
 * already loads (`/api/desk/worklist`, queue.oldestSeconds), so it costs
 * no call of its own. Below it, the last five desk events the viewer may
 * see (`/api/desk/events`, migration 249).
 */
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CheckCircle2, Clock, Copy, Hourglass, XCircle } from 'lucide-react';

import { parseEvents, type EventKey, type EventView } from '@/lib/desk/events';
import { stripAge } from '@/lib/desk/strip';

const EVENT_ICON = {
  filed: CheckCircle2,
  waiting: Hourglass,
  rejected: XCircle,
  duplicate: Copy,
} satisfies Record<EventKey, typeof Clock>;

/** The last five desk events the viewer may see (migration 249); nothing on any failure. */
function LiveEvents() {
  const t = useTranslations('DeskStrip');
  const [events, setEvents] = useState<EventView[]>([]);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch('/api/desk/events?limit=5', {
          cache: 'no-store',
        });
        if (res.ok && live) setEvents(parseEvents(await res.json()));
      } catch {
        /* the list is optional */
      }
    })();
    return () => {
      live = false;
    };
  }, []);
  if (events.length === 0) return null;
  return (
    <section aria-label={t('liveTitle')} className="space-y-1">
      <p className="text-muted-foreground text-xs">{t('liveTitle')}</p>
      <ul className="space-y-0.5 text-xs">
        {events.map((e, n) => {
          const Icon = EVENT_ICON[e.key];
          return (
            <li key={`${e.at}-${n}`} className="flex items-center gap-1.5">
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>
                {t(
                  `live.${e.key === 'filed' && e.caseNumber ? 'filedTo' : e.key}`,
                  {
                    who: e.who ?? t('liveSomeone'),
                    case: e.caseNumber ?? '',
                  }
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function DeskStrip({
  waiting,
  oldestSeconds,
}: {
  waiting: number;
  oldestSeconds: number | null;
}) {
  const t = useTranslations('DeskStrip');
  const age = stripAge(oldestSeconds);
  return (
    <div className="space-y-2">
      {waiting > 0 && age && (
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
      )}
      <LiveEvents />
    </div>
  );
}
