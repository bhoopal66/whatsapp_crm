'use client';

/**
 * Jev on desk uploads (migration 350), owners and admins: the workspace
 * switch (off by default) and each bank's mode. Shadow first: Jev answers
 * each upload and the answers are stored for the evaluation, but nobody
 * sees them. On shows a band only where a threshold has been set after
 * that evaluation. Saved on each change; the server decides who may.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Card, CardContent } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import {
  JUDGE_MODES,
  type JudgeMode,
  type JudgeSettings,
} from '@/lib/desk/judge';

import { deskApi, type DeskAnswer } from './desk-api';
import { DeskSelect } from './desk-select';
import { LoadFailed } from './load-failed';

export function JudgeSettingsCard() {
  const t = useTranslations('Desk');
  const [s, setS] = useState<JudgeSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    () =>
      deskApi.judge().then((r) => {
        setFailed(!r.ok);
        if (r.ok) setS(r.data);
        else toast.error(r.error);
      }),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);
  if (!s)
    return failed ? (
      <Card>
        <CardContent>
          <LoadFailed title={t('judge.title')} onRetry={load} />
        </CardContent>
      </Card>
    ) : null;
  const apply = async (p: Promise<DeskAnswer<JudgeSettings>>) => {
    setBusy(true);
    const r = await p;
    if (r.ok) {
      setS(r.data);
      toast.success(t('judge.saved'));
    } else toast.error(r.error);
    setBusy(false);
  };
  return (
    <Card>
      <CardContent className="space-y-4 text-sm">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-foreground text-base font-semibold">
              {t('judge.title')}
            </h2>
            <p className="text-muted-foreground">{t('judge.hint')}</p>
          </div>
          <Switch
            checked={s.enabled}
            onCheckedChange={(v) =>
              void apply(deskApi.setJudge(v, s.strongTarget))
            }
            disabled={busy}
            aria-label={t('judge.title')}
          />
        </div>
        {s.enabled && s.banks.length > 0 && (
          <ul className="divide-border divide-y rounded-md border">
            {s.banks.map((b) => (
              <li
                key={b.bankCode}
                className="flex flex-wrap items-center gap-3 px-3 py-2"
              >
                <span className="text-foreground min-w-0 flex-1">
                  {b.bankCode}
                </span>
                <DeskSelect
                  className="w-40"
                  ariaLabel={t('judge.modeFor', { bank: b.bankCode })}
                  value={b.mode}
                  placeholder={t('judge.modes.off')}
                  disabled={busy}
                  options={JUDGE_MODES.map((m) => ({
                    value: m,
                    label: t(`judge.modes.${m}`),
                  }))}
                  onChange={(v) =>
                    void apply(deskApi.setJudgeBank(b.bankCode, v as JudgeMode))
                  }
                />
              </li>
            ))}
          </ul>
        )}
        {s.enabled && (
          <p className="text-muted-foreground text-xs">
            {t('judge.noBankShadow')}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
