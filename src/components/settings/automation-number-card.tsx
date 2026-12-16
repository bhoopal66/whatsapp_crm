'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, QrCode, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  AUTOMATION_NUMBER_BASE,
  removeAutomationNumber,
  setAutomationFallback,
} from '@/lib/staff-alerts/client';
import type { AutomationNumberResponse } from '@/lib/staff-alerts/types';
import {
  automationNumberName,
  automationNumberState,
  automationPhone,
} from '@/lib/staff-alerts/view';

import { OpenWAConnectDialog } from './openwa-connect-dialog';

/**
 * The one WhatsApp number that sends only the automatic messages to staff
 * (443): scan it, link it again, remove it, and whether another company
 * number may send while it is disconnected.
 */
export function AutomationNumberCard({
  info,
  onChange,
  onReload,
}: {
  /** Null when it could not be read. */
  info: AutomationNumberResponse | null;
  onChange: (next: AutomationNumberResponse) => void;
  onReload: () => Promise<void>;
}) {
  const t = useTranslations('StaffAlerts.automationNumber');
  const tOpenwa = useTranslations('Settings.numbers.openwa');
  const [scanOpen, setScanOpen] = useState(false);
  /**
   * The number being scanned, null for a new one. Set when the dialog
   * opens: a new number that appears in `info` meanwhile must not turn
   * the open dialog into a second scan.
   */
  const [scanId, setScanId] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);

  /** One request at a time: a second click before the answer does nothing. */
  const once = async (work: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    await work();
    working.current = false;
    setBusy(false);
  };

  if (!info)
    return (
      <div className="bg-card flex flex-wrap items-center gap-3 rounded-lg border p-4 text-sm">
        <p className="text-destructive">{t('loadFailed')}</p>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void once(onReload)}
        >
          {t('retry')}
        </Button>
      </div>
    );

  const { number } = info;
  const state = automationNumberState(number);
  const phone = number && automationPhone(number);

  const scan = (id: string | null) => {
    setScanId(id);
    setScanOpen(true);
  };

  const setFallback = (fallback: boolean) =>
    once(async () => {
      if (!number) return;
      onChange({ ...info, number: { ...number, fallback } });
      const res = await setAutomationFallback(fallback);
      if (res.ok) {
        onChange(res.data);
        return;
      }
      onChange(info);
      toast.error(t('saveFailed'));
    });

  const remove = () =>
    once(async () => {
      setAsking(false);
      if (!number) return;
      const res = await removeAutomationNumber(number.id);
      // 404: somebody else, or the server itself, removed it meanwhile.
      if (!res.ok && res.status !== 404) {
        toast.error(t('removeFailed'));
        return;
      }
      if (res.ok && res.data?.gatewayCleanup === 'incomplete') {
        toast.warning(tOpenwa('gatewayIncomplete'));
      } else {
        toast.success(t('removed'));
      }
      onChange({ ...info, number: null });
    });

  const removeButton = (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      onClick={() => setAsking(true)}
    >
      {busy ? <Loader2 className="animate-spin" /> : <Trash2 />}
      {t('remove')}
    </Button>
  );

  return (
    <section className="bg-card space-y-4 rounded-lg border p-4">
      <div className="space-y-1">
        <h3 className="text-foreground text-sm font-medium">{t('title')}</h3>
        {state === 'none' ? (
          <p className="text-muted-foreground text-sm">{t('intro')}</p>
        ) : null}
        {state === 'unlinked' ? (
          <p className="text-muted-foreground text-sm">{t('waiting')}</p>
        ) : null}
        {state === 'connected' ? (
          <p className="text-muted-foreground text-sm">{t('sendsAll')}</p>
        ) : null}
      </div>

      {state === 'none' ? (
        <div className="space-y-2">
          <Button
            size="sm"
            disabled={!info.configured}
            onClick={() => scan(null)}
          >
            <QrCode />
            {t('scan')}
          </Button>
          {!info.configured ? (
            <p className="text-muted-foreground text-xs">
              {tOpenwa('notConfigured')}
            </p>
          ) : null}
        </div>
      ) : null}

      {number && state === 'unlinked' ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={() => scan(number.id)}>
            <QrCode />
            {t('scanCode')}
          </Button>
          {removeButton}
        </div>
      ) : null}

      {number && (state === 'connected' || state === 'disconnected') ? (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="text-foreground min-w-0 text-sm font-medium break-words">
              {automationNumberName(number)}
            </p>
            {phone ? (
              <span dir="ltr" className="text-muted-foreground text-sm">
                {phone}
              </span>
            ) : null}
            <Badge
              className={
                state === 'connected'
                  ? 'bg-success-soft text-success'
                  : 'bg-destructive-soft text-destructive'
              }
            >
              {t(state)}
            </Badge>
          </div>

          {state === 'disconnected' ? (
            <p className="bg-warning-soft text-warning rounded-md px-3 py-2 text-sm">
              {t(number.fallback ? 'othersSend' : 'nothingSent')}
            </p>
          ) : null}

          <div className="flex items-start gap-3">
            <Switch
              checked={number.fallback}
              disabled={busy}
              onCheckedChange={(v) => void setFallback(!!v)}
              aria-label={t('fallback')}
              className="mt-0.5"
            />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-foreground text-sm">{t('fallback')}</p>
              <p className="text-muted-foreground text-xs">
                {t('fallbackHint')}
              </p>
            </div>
          </div>

          <p className="text-muted-foreground text-xs">{t('replies')}</p>

          <div className="flex flex-wrap gap-2">
            {state === 'disconnected' ? (
              <Button size="sm" disabled={busy} onClick={() => scan(number.id)}>
                <QrCode />
                {t('scanAgain')}
              </Button>
            ) : null}
            {removeButton}
          </div>
        </>
      ) : null}

      <OpenWAConnectDialog
        open={scanOpen}
        onOpenChange={setScanOpen}
        onChanged={() => void onReload()}
        baseUrl={AUTOMATION_NUMBER_BASE}
        relinkConfigId={scanId}
        title={t(scanId ? 'linkTitle' : 'newTitle')}
        description={t(scanId ? 'linkDescription' : 'newDescription')}
        suggestedName={t('suggestedName')}
      />
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('removeTitle')}
        description={t(
          state === 'unlinked' ? 'removeWaitingBody' : 'removeBody'
        )}
        cancelLabel={t('cancel')}
        confirmLabel={t('remove')}
        onConfirm={() => void remove()}
        destructive
      />
    </section>
  );
}
