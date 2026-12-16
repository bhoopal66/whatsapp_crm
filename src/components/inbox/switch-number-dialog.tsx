'use client';

// ============================================================
// "{name} is disconnected": the question before an ongoing chat moves to
// another WhatsApp number. The CRM never moves one by itself, because
// the customer sees a different number. Only the confirm button here
// switches the chat, and only then is a refused message sent again.
// ============================================================

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  useNumberWriter,
  type AccountNumber,
} from '@/hooks/use-whatsapp-numbers';
import { switchOffer, type SwitchOffer } from '@/lib/inbox/switch-offer';
import { putConversationSendChannel } from '@/lib/inbox/switch-send-channel';
import {
  channelDisplayName,
  channelNameWithPhone,
} from '@/lib/whatsapp/channel-management';
import { cn } from '@/lib/utils';

export interface SwitchQuestion<T> extends SwitchOffer {
  conversationId: string;
  /** Every number that refused this message so far. */
  refused: readonly string[];
  /** The refused send, to go again after the switch; null: none. */
  resend: T | null;
}

/**
 * The open question, if any. `ask` answers false when there is nothing to
 * offer (or a question is already open), and the caller does what it did
 * before. A question belongs to its `scope` (the open chat, the contact)
 * and goes away with it.
 */
export function useSwitchNumber<T>({
  scope,
  allowed,
  numbers,
}: {
  scope: string | null;
  allowed: boolean;
  numbers: readonly AccountNumber[] | null;
}) {
  const writer = useNumberWriter();
  const [question, setQuestion] = useState<SwitchQuestion<T> | null>(null);
  const openRef = useRef(false);

  const offerFor = (downId: string, refused?: readonly string[]) =>
    switchOffer({ allowed, numbers, downId, refused, writer });
  // A send is answered long after it started: judge by what is known then.
  const offerRef = useRef(offerFor);
  useLayoutEffect(() => {
    offerRef.current = offerFor;
  });

  const close = useCallback(() => {
    openRef.current = false;
    setQuestion(null);
  }, []);
  useLayoutEffect(() => close, [scope, close]);

  const ask = useCallback(
    (
      conversationId: string,
      downId: string,
      resend: T | null,
      refusedBefore: readonly string[] = []
    ): boolean => {
      if (openRef.current) return false;
      const refused = [...refusedBefore, downId];
      const offer = offerRef.current(downId, refused);
      if (!offer) return false;
      openRef.current = true;
      setQuestion({ ...offer, conversationId, refused, resend });
      return true;
    },
    []
  );

  return { question, offerFor, ask, close };
}

/** Mount only while there is a question: each one starts afresh. */
export function SwitchNumberDialog<T>({
  question,
  onNotNow,
  onSwitched,
}: {
  question: SwitchQuestion<T>;
  onNotNow: () => void;
  /** The chat is on the chosen number, `to`, now. */
  onSwitched: (question: SwitchQuestion<T>, to: AccountNumber) => void;
}) {
  const t = useTranslations('Inbox.switchNumber');
  const tSwitch = useTranslations('Inbox.channelSwitch');
  const [chosen, setChosen] = useState(question.numbers[0]);
  const [busy, setBusy] = useState(false);
  const sending = question.resend !== null;

  async function confirm() {
    if (busy) return;
    setBusy(true);
    const result = await putConversationSendChannel(
      question.conversationId,
      chosen.id
    );
    if (!result.ok) {
      setBusy(false);
      toast.error(result.error || tSwitch('failed'));
      return;
    }
    toast.success(
      tSwitch('switchedTo', { name: channelNameWithPhone(chosen) })
    );
    onSwitched(question, chosen);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onNotNow();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="leading-snug">
            {t('title', { name: question.downName })}
          </DialogTitle>
          <DialogDescription>
            {t(sending ? 'sendText' : 'switchText')}
          </DialogDescription>
        </DialogHeader>
        <SwitchNumberChoices
          numbers={question.numbers}
          chosenId={chosen.id}
          disabled={busy}
          onChoose={setChosen}
        />
        <DialogFooter>
          <Button variant="outline" onClick={onNotNow} disabled={busy}>
            {t('notNow')}
          </Button>
          <Button onClick={() => void confirm()} disabled={busy}>
            {busy && <Loader2 className="animate-spin" aria-hidden />}
            {t(sending ? 'switchAndSend' : 'switchNumber')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SwitchNumberChoices({
  numbers,
  chosenId,
  disabled,
  onChoose,
}: {
  numbers: readonly AccountNumber[];
  chosenId: string;
  disabled: boolean;
  onChoose: (n: AccountNumber) => void;
}) {
  const t = useTranslations('Inbox.switchNumber');
  return (
    <RadioGroup
      aria-label={t('listLabel')}
      value={chosenId}
      onValueChange={(id) => {
        const n = numbers.find((x) => x.id === id);
        if (n) onChoose(n);
      }}
      disabled={disabled}
    >
      {numbers.map((n) => (
        <label
          key={n.id}
          className={cn(
            'border-border flex cursor-pointer items-center gap-3 rounded-md border p-3',
            n.id === chosenId && 'border-primary',
            disabled && 'cursor-not-allowed opacity-60'
          )}
        >
          <RadioGroupItem value={n.id} />
          <span className="text-foreground min-w-0 flex-1 text-sm break-words">
            {channelNameWithPhone(n)}
          </span>
        </label>
      ))}
    </RadioGroup>
  );
}

/**
 * The number this chat replies from has dropped. Agents kept writing
 * replies into a logged-out number for three hours because only the admin
 * screen said so, and none of those replies were saved. This warns and
 * does not block: the status can lag behind the phone.
 */
export function NumberDownBanner({
  number,
  onUseAnother,
}: {
  number: AccountNumber;
  /** Null: there is no other number to offer this person. */
  onUseAnother: (() => void) | null;
}) {
  const t = useTranslations('Inbox.switchNumber');
  const tThread = useTranslations('Inbox.messageThread');
  const name = channelDisplayName(number);
  return (
    <div
      role="status"
      className="bg-wa-panel-header text-wa-warning border-warning/40 flex items-start gap-2 border-t px-3 py-2 text-xs sm:px-4"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        {onUseAnother
          ? t('banner', { name })
          : tThread(
              number.provider === 'meta'
                ? 'numberDisconnectedMeta'
                : 'numberDisconnected',
              { name }
            )}
      </span>
      {onUseAnother && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="shrink-0"
          onClick={onUseAnother}
        >
          {t('useAnother')}
        </Button>
      )}
    </div>
  );
}
