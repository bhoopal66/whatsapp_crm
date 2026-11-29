'use client';

/**
 * The Ready check's gate (migration 349), owners and admins: when on, a
 * desk case's packet is built only once its Ready check passes (every
 * required document accepted and valid for the bank's minimum, and a
 * person's sign-off newer than the newest file). Off by default. Turning
 * it on needs the case file reviewer on; the server refuses otherwise
 * (REVIEWER_OFF) and the card shows its reason. Saved on each switch.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Card, CardContent } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';

import { deskApi, type DeskGate } from './desk-api';
import { LoadFailed } from './load-failed';

export function GateSettings() {
  const t = useTranslations('Desk');
  const [gate, setGate] = useState<DeskGate | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    () =>
      deskApi.gate().then((r) => {
        setFailed(!r.ok);
        if (r.ok) setGate(r.data);
        else toast.error(r.error);
      }),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);
  if (!gate)
    return failed ? (
      <Card>
        <CardContent>
          <LoadFailed title={t('ready.gateTitle')} onRetry={load} />
        </CardContent>
      </Card>
    ) : null;
  const save = async (on: boolean) => {
    setBusy(true);
    const r = await deskApi.setGate(on);
    if (r.ok) {
      setGate(r.data);
      toast.success(t(on ? 'ready.gateOn' : 'ready.gateOff'));
    } else toast.error(r.error);
    setBusy(false);
  };
  return (
    <Card>
      <CardContent className="flex items-start gap-4 text-sm">
        <div className="min-w-0 flex-1">
          <h2 className="text-foreground text-base font-semibold">
            {t('ready.gateTitle')}
          </h2>
          <p className="text-muted-foreground">{t('ready.gateHint')}</p>
        </div>
        <Switch
          checked={gate.buildRequiresReady}
          onCheckedChange={(v) => void save(v)}
          disabled={busy}
          aria-label={t('ready.gateTitle')}
        />
      </CardContent>
    </Card>
  );
}
