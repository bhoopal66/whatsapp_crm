'use client';

import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { formatPhoneDisplay } from '@/lib/contacts/phone-format';
import { channelDisplayName } from '@/lib/whatsapp/channel-management';
import {
  numberPhone,
  type NumberCheck,
  type NumberRow,
} from '@/lib/whatsapp/number-overview';

import { Steps, WHAPI_PANEL } from './parts';

export interface WhapiFix {
  row: NumberRow;
  /** Link the phone again, or renew the channel: both happen at Whapi. */
  kind: 'whapi' | 'renew';
}

/** What to do at Whapi, step by step, and "Check again" at the end. */
export function WhapiFixDialog({
  fix,
  onClose,
  onCheck,
}: {
  fix: WhapiFix | null;
  onClose: () => void;
  onCheck: (row: NumberRow) => Promise<NumberCheck>;
}) {
  const t = useTranslations('Settings.waHub.whapiFix');
  const tHub = useTranslations('Settings.waHub');
  // By number: an answer can come after its dialog was shut, and find the
  // dialog of another one open.
  const [askingId, setAskingId] = useState<string | null>(null);
  const [downId, setDownId] = useState<string | null>(null);

  const row = fix?.row ?? null;
  const name = row ? channelDisplayName(row) : '';
  const phone = row ? numberPhone(row) : null;
  const checking = row !== null && askingId === row.id;
  const stillDown = row !== null && downId === row.id;

  const openId = useRef<string | null>(null);
  useEffect(() => {
    openId.current = row?.id ?? null;
  }, [row]);

  function close() {
    setDownId(null);
    onClose();
  }

  async function checkAgain(target: NumberRow) {
    setAskingId(target.id);
    setDownId(null);
    const said = await onCheck(target);
    setAskingId((id) => (id === target.id ? null : id));
    if (said.linked) {
      toast.success(t('done', { name: channelDisplayName(target) }));
      if (openId.current === target.id) close();
    } else if (openId.current === target.id) {
      setDownId(target.id);
    }
  }

  return (
    <Dialog open={fix !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="border-border bg-popover text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t(fix?.kind === 'renew' ? 'renew.title' : 'whapi.title', { name })}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t(fix?.kind === 'renew' ? 'renew.body' : 'whapi.body')}
          </DialogDescription>
        </DialogHeader>
        <Steps
          steps={[
            t('open'),
            <>
              {t('channel')}{' '}
              <code
                dir="ltr"
                className="bg-muted rounded px-1.5 py-0.5 text-xs"
              >
                {row?.phone_number_id}
              </code>
            </>,
            fix?.kind === 'renew'
              ? t('renew.step')
              : phone
                ? t.rich('whapi.stepPhone', {
                    phone: () => (
                      <bdi dir="ltr" className="whitespace-nowrap">
                        {formatPhoneDisplay(phone)}
                      </bdi>
                    ),
                  })
                : t('whapi.step'),
            t('back'),
          ]}
        />
        {stillDown ? (
          <p
            role="status"
            className="border-warning/30 bg-warning-soft text-warning rounded-md border px-3 py-2 text-sm"
          >
            {t('stillDown')}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            variant="outline"
            render={
              <a href={WHAPI_PANEL} target="_blank" rel="noopener noreferrer" />
            }
            nativeButton={false}
          >
            {tHub('connection.openPanel')}
            <ExternalLink aria-hidden className="size-4" />
          </Button>
          <Button
            onClick={() => row && void checkAgain(row)}
            disabled={checking}
          >
            {checking ? <Loader2 className="size-4 animate-spin" /> : null}
            {checking ? tHub('checkingNow') : t('checkAgain')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
