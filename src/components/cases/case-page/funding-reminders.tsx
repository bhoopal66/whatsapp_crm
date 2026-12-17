'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { BellOff, BellRing } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import type { CaseFundingReminders } from '@/lib/staff-alerts/unfunded';
import { createClient } from '@/lib/supabase/client';

import { formatDay } from './change-checks-strip';

/**
 * Under the title of a case that is approved and not funded (451):
 * whether its reminders run, what the customer got so far, and the button
 * that stops them. Nothing while both automations are off or when the
 * read fails: the page does not wait for it.
 */
export function FundingReminders({
  caseId,
  refreshKey,
}: {
  caseId: string;
  /** Changes whenever the page read the case again. */
  refreshKey: unknown;
}) {
  const t = useTranslations('CasePage.funding');
  const locale = useLocale();
  const [view, setView] = useState<CaseFundingReminders | null>(null);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let current = true;
    void createClient()
      .rpc('funding_reminders', { p_case: caseId })
      .then(({ data, error }) => {
        // A failed read keeps what is shown.
        if (current && !error) setView(data as CaseFundingReminders | null);
      });
    return () => {
      current = false;
    };
  }, [caseId, refreshKey, round]);

  if (!view) return null;

  const stopped = view.stopped_at !== null;
  const change = async () => {
    setBusy(true);
    const { error } = await createClient().rpc('funding_reminders_stop', {
      p_case: caseId,
      p_stop: !stopped,
    });
    setBusy(false);
    if (error) toast.error(t('failed'));
    setRound((r) => r + 1);
  };

  const { blocked, customer_on, sent } = view;
  const text = [
    stopped
      ? t('stoppedOn', { day: formatDay(locale, view.stopped_at) })
      : view.staff_on && t(view.has_person ? 'staff' : 'nobody'),
    sent > 0
      ? t('customerSent', { n: sent, day: formatDay(locale, view.last) })
      : customer_on && !blocked && t('customerNone'),
    customer_on &&
      blocked &&
      blocked !== 'stopped' &&
      t(`noMessage.${blocked}`),
  ]
    .filter(Boolean)
    .join(' ');
  const Icon = stopped ? BellOff : BellRing;

  return (
    <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <p role="status" className="inline-flex items-start gap-1">
        <Icon className="mt-px size-3.5 shrink-0" aria-hidden />
        {text}
      </p>
      {view.can_change && (
        <Button
          variant="outline"
          size="xs"
          disabled={busy}
          onClick={() => void change()}
        >
          {stopped ? t('start') : t('stop')}
        </Button>
      )}
    </div>
  );
}
