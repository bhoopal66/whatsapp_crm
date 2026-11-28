'use client';

/**
 * How often the tray's suggested case matched what the sorter did, the
 * last 7 days (migration 341). Owners and admins only: the panel mounts
 * it for them, and the API refuses everyone else. The suggestion stays
 * advice; it never pre-selects or files anything.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { deskApi } from '@/components/desk/desk-api';
import { LoadFailed } from '@/components/desk/load-failed';
import { Card, CardContent } from '@/components/ui/card';
import {
  agreementShare,
  type SuggestionAgreement,
} from '@/lib/desk/suggestion-agreement';

export function SuggestionAgreementView({
  agreement,
}: {
  agreement: SuggestionAgreement;
}) {
  const t = useTranslations('CaseDeskSettings.agreement');
  const share = agreementShare(agreement);
  const rows: [string, number][] = [
    [t('same'), agreement.sameCase],
    [t('different'), agreement.differentCase],
    [t('new'), agreement.newCase],
    [t('rejected'), agreement.rejected],
  ];
  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-foreground text-base font-semibold">
            {t('title')}
          </h2>
          <span className="text-muted-foreground text-xs">{t('window')}</span>
        </div>
        <p className="text-foreground text-sm">
          {share === null
            ? t('none')
            : t('share', { percent: Math.round(share * 100) })}
        </p>
        <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
          {rows.map(([label, n]) => (
            <div key={label} className="bg-card-2 rounded-md p-2">
              <dt className="text-muted-foreground text-xs">{label}</dt>
              <dd className="text-foreground font-medium tabular-nums">{n}</dd>
            </div>
          ))}
        </dl>
        <p className="text-muted-foreground text-xs">{t('advice')}</p>
      </CardContent>
    </Card>
  );
}

export function SuggestionAgreementCard() {
  const t = useTranslations('CaseDeskSettings.agreement');
  const [agreement, setAgreement] = useState<SuggestionAgreement | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    () =>
      deskApi.suggestionAgreement().then((r) => {
        setFailed(!r.ok);
        if (r.ok) setAgreement(r.data);
      }),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);
  if (!agreement)
    return failed ? (
      <Card>
        <CardContent>
          <LoadFailed title={t('failed')} onRetry={load} />
        </CardContent>
      </Card>
    ) : null;
  return <SuggestionAgreementView agreement={agreement} />;
}
