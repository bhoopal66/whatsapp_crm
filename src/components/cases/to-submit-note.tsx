'use client';

import { useLocale, useTranslations } from 'next-intl';
import { BellRing } from 'lucide-react';

import { threadTime } from '@/lib/inbox/thread-time';
import type { ToSubmitReminder } from '@/lib/staff-alerts/reminder-line';
import { waited } from '@/lib/staff-alerts/to-submit';

/**
 * "WhatsApp reminder sent to Kabita: the case has been in To submit for 5
 * days": the line a To submit summary leaves in the history of a chat it
 * named (442). Drawn like the chat's other notes; the customer never gets
 * it.
 */
export function ToSubmitNote({
  reminder,
  earlier = 0,
}: {
  reminder: ToSubmitReminder;
  /** Days before this one with the same reminder and nothing in between. */
  earlier?: number;
}) {
  const t = useTranslations('ToSubmitNote');
  const locale = useLocale();
  const people = new Intl.ListFormat(locale).format(
    (reminder.people.length ? reminder.people : [null]).map(
      (name) => name ?? t('someone')
    )
  );
  const w = waited(reminder.since, new Date(reminder.at));
  const time = t(w.unit, { n: w.n });
  return (
    <div className="my-3 flex justify-center" role="note">
      <span
        title={t('staffOnly')}
        className="bg-wa-date-chip text-wa-date-chip-fg inline-flex max-w-[90%] items-center gap-1.5 rounded-lg px-3 py-1 text-[11.5px] shadow-[0_1px_0.5px_rgba(11,20,26,0.13)]"
      >
        <BellRing className="h-3 w-3 shrink-0" aria-hidden />
        <span>
          {reminder.bank
            ? t('sentBank', { people, bank: reminder.bank, time })
            : t('sent', { people, time })}
          {earlier > 0 && <> · {t('earlier', { n: earlier })}</>}
          <span className="ms-1 opacity-70">· {threadTime(reminder.at)}</span>
        </span>
      </span>
    </div>
  );
}
