'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, ExternalLink, Loader2 } from 'lucide-react';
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

export type WhapiFix = { row: NumberRow } & (
  | {
      /** Link the phone again, or renew the channel: both happen at Whapi. */
      kind: 'whapi' | 'renew';
    }
  | {
      /**
       * Have Whapi's support restart the channel, or WhatsApp lift its block.
       * The message is for Whapi's support.
       */
      kind: 'support' | 'appeal';
      message: string;
    }
);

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

  const kind = fix?.kind ?? 'whapi';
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

  const phoneNumber = () => (
    <bdi dir="ltr" className="whitespace-nowrap">
      {phone ? formatPhoneDisplay(phone) : null}
    </bdi>
  );

  function steps(): ReactNode[] {
    switch (fix?.kind) {
      case 'support':
        return [
          t('support.open'),
          <SupportMessage
            key="message"
            lead={t('support.send')}
            text={fix.message}
          />,
          t('support.back'),
        ];
      case 'appeal':
        return [
          phone
            ? t.rich('appeal.openPhone', { phone: phoneNumber })
            : t('appeal.open'),
          t('appeal.review'),
          <SupportMessage
            key="message"
            lead={t('appeal.notBlocked')}
            text={fix.message}
          />,
          t('appeal.back'),
        ];
      default:
        return [
          t('open'),
          <>
            {t('channel')}{' '}
            <code dir="ltr" className="bg-muted rounded px-1.5 py-0.5 text-xs">
              {row?.phone_number_id}
            </code>
          </>,
          kind === 'renew'
            ? t('renew.step')
            : phone
              ? t.rich('whapi.stepPhone', { phone: phoneNumber })
              : t('whapi.step'),
          t('back'),
        ];
    }
  }

  return (
    <Dialog open={fix !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="border-border bg-popover text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t(`${kind}.title`, { name })}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t(`${kind}.body`)}
          </DialogDescription>
        </DialogHeader>
        <Steps steps={steps()} />
        <p className="text-muted-foreground text-xs">{t('rest')}</p>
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

/** When to send it, and the words to send, ready to copy. */
function SupportMessage({ lead, text }: { lead: string; text: string }) {
  const t = useTranslations('Settings.waHub.whapiFix.support');
  const tHub = useTranslations('Settings.waHub.connection');

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('copied'));
    } catch {
      toast.error(tHub('copyFailed'));
    }
  }

  return (
    <>
      {lead}
      <span
        dir="ltr"
        lang="en"
        className="bg-muted mt-1.5 mb-2 block rounded-md px-3 py-2 text-start text-xs"
      >
        {text}
      </span>
      <Button size="sm" variant="outline" onClick={() => void copy()}>
        <Copy aria-hidden className="size-4" />
        {t('copy')}
      </Button>
    </>
  );
}
