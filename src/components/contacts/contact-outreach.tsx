'use client';

// Writing to a contact from the contact screens: a plain message (the
// Whapi number) or an approved template (the Meta number), each
// find-or-creating the conversation through POST /api/whatsapp/send.
//
// Templates exist because Meta only allows a business-initiated
// conversation to start with a pre-approved one; the Whapi transport
// has no such rule and no template registry, so on a WhatsApp-Web
// channel an ordinary text is the *normal* way to say hello and
// templates are just saved canned replies. The send route accepts
// `contact_id` with any message type and find-or-creates the
// conversation, so neither needs an inbound message first.
//
// Which number each action goes out on: with both providers connected
// the two buttons split by nature, a free-form message on the Whapi
// number (no service window to fall outside of) and an approved
// template on the Meta number (the only thing that opens a
// business-initiated conversation there). The send route is told the
// provider explicitly; when that provider isn't connected it falls
// back to the account default, and `ContactChannelHint` says so
// instead of surprising the agent (`predictSendChannels`).
//
// `useContactOutreach` keeps the trigger and the dialogs apart, so a
// host can put the buttons in one place (the sheet's header) and mount
// the dialogs elsewhere (beside the sheet, not inside it).
// `ContactOutreach` renders both together.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Loader2, LayoutTemplate, MessageSquarePlus, Send } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { OutreachBanner } from '@/components/inbox/outreach-banner';
import {
  SwitchNumberDialog,
  useSwitchNumber,
} from '@/components/inbox/switch-number-dialog';
import {
  TemplatePicker,
  type TemplateSendValues,
} from '@/components/inbox/template-picker';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/hooks/use-auth';
import { useFailureWords } from '@/hooks/use-failure-words';
import { useMyOutreach } from '@/hooks/use-my-outreach';
import {
  forgetNumberLoads,
  useAccountNumbers,
  type AccountNumber,
} from '@/hooks/use-whatsapp-numbers';
import { invalidateCached } from '@/lib/client-cache';
import type { ContactThread } from '@/lib/contacts/contact-thread';
import {
  personalSendFailureKey,
  showPersonalOption,
  type PersonalNumberInfo,
} from '@/lib/contacts/personal-outreach';
import type { SendChannelPrediction } from '@/lib/contacts/predict-send-channels';
import { appStatus } from '@/lib/http/app-status';
import { RequestError } from '@/lib/http/failure';
import { downNumberOf, maySwitchNumber } from '@/lib/inbox/switch-offer';
import { limitNotices } from '@/lib/team-activity/thread-guard';
import { providerLabel } from '@/lib/whatsapp/channel-management';
import { contactTemplateSendsFrom } from '@/lib/whatsapp/template-offer';
import type { MessageTemplate } from '@/types';

export function channelName(c: AccountNumber): string {
  const name = c.label || c.waba_id || c.phone_number_id;
  return `${name} (${providerLabel(c.provider)})`;
}

export interface ContactOutreachProps {
  /** The contact written to; null: nothing to send to. */
  contact: { id: string; phone: string | null } | null;
  /** Its thread: whether a message would start a chat. */
  thread: ContactThread;
  prediction: SendChannelPrediction;
  /** After a message or template was accepted. */
  onSent?: () => void;
  /** A number was refused as disconnected, or the chat moved off it: the
   *  numbers behind `prediction` are to be read again. */
  onNumberDown?: () => void;
}

export interface ContactOutreachState {
  openMessage: () => void;
  openTemplate: () => void;
  /** "Message from my WhatsApp": true when the viewer has a connected
   *  personal number (migration 191). */
  canMessagePersonal: boolean;
  openPersonalMessage: () => void;
  sendingMessage: boolean;
  sendingTemplate: boolean;
  /** The message dialog and the template picker; mount once. */
  dialogs: ReactNode;
}

export function useContactOutreach({
  contact,
  thread,
  prediction,
  onSent,
  onNumberDown,
}: ContactOutreachProps): ContactOutreachState {
  const t = useTranslations('Contacts.detailView');
  const failureWords = useFailureWords();
  const router = useRouter();
  const { user, accountRole } = useAuth();
  const contactId = contact?.id ?? null;
  // Where the person moved the chat from here: the page still shows it as
  // it was loaded.
  const [moved, setMoved] = useState<{
    contactId: string | null;
    to: AccountNumber;
  } | null>(null);
  const messageChannel =
    moved?.contactId === contactId ? moved.to : prediction.messageChannel;

  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [sendingTemplate, setSendingTemplate] = useState(false);

  const [messageDialogOpen, setMessageDialogOpen] = useState(false);
  const [messageText, setMessageText] = useState('');
  // When the message dialog opened: whether the message would start a
  // chat (nothing said for 24 hours) is judged against it.
  const [messageDialogOpenedAt, setMessageDialogOpenedAt] = useState(0);
  const [sendingMessage, setSendingMessage] = useState(false);
  // The message dialog sends from the viewer's own WhatsApp.
  const [personalMode, setPersonalMode] = useState(false);

  // Asked when the chat's number refused the message as disconnected. Who
  // sees the chat only through a share is not known here: the server
  // refuses their switch.
  const [numbersRefresh, setNumbersRefresh] = useState(0);
  const numbers = useAccountNumbers(messageDialogOpen, numbersRefresh);
  const switching = useSwitchNumber<{ reason: string }>({
    scope: contactId,
    numbers,
    allowed: maySwitchNumber({
      role: accountRole,
      isPersonalChat: personalMode,
      shareOnly: false,
    }),
  });
  const refreshNumbers = () => {
    invalidateCached('whatsapp-channels:');
    setNumbersRefresh((n) => n + 1);
    onNumberDown?.();
  };

  // The viewer's personal number (null until known, or not allowed one).
  const [personalInfo, setPersonalInfo] = useState<PersonalNumberInfo | null>(
    null
  );
  const askPersonal = !!contactId && !!accountRole && accountRole !== 'viewer';
  useEffect(() => {
    if (!askPersonal) return;
    let live = true;
    void fetch('/api/whatsapp/personal')
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (live) setPersonalInfo(info as PersonalNumberInfo | null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [askPersonal]);
  const canMessagePersonal = showPersonalOption(personalInfo);

  // Team activity (migration 068): a message from here usually starts
  // a chat, so warn at the day's new-chat limit before it is typed.
  const myOutreach = useMyOutreach(
    messageDialogOpen && accountRole && accountRole !== 'viewer'
      ? user?.id
      : null,
    messageDialogOpenedAt
  );
  const messageNotices = useMemo(() => {
    // As in the inbox: nothing for 24 hours, and the customer did not
    // write last (answering them is a reply, however late).
    const lastAt = thread.last ? Date.parse(thread.last.at) : null;
    const starting =
      !thread.last?.byCustomer &&
      (lastAt === null ||
        !Number.isFinite(lastAt) ||
        lastAt <= messageDialogOpenedAt - 24 * 3600_000);
    return limitNotices({
      starting,
      day: myOutreach,
      channelId: messageChannel?.id ?? null,
      provider:
        messageChannel?.provider === 'whapi' ||
        messageChannel?.provider === 'meta' ||
        messageChannel?.provider === 'openwa'
          ? messageChannel.provider
          : null,
    });
  }, [thread.last, messageDialogOpenedAt, myOutreach, messageChannel]);

  /** `switched`: the chat was just moved, and its pin picks the number. */
  async function handleSendMessage(switched?: {
    conversationId: string;
    refused: readonly string[];
  }) {
    const text = messageText.trim();
    if (!contactId || !text || sendingMessage) return;

    setSendingMessage(true);
    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message_type: 'text',
          content_text: text,
          ...(switched
            ? { conversation_id: switched.conversationId }
            : {
                // Same find-or-create path the template send uses —
                // omitting conversation_id lets the route open the thread
                // if this is the first contact we've ever had with this
                // number.
                contact_id: contactId,
                // A plain message belongs on a linked-device number
                // (Whapi, else OpenWA) — see the note at the top of this
                // file.
                ...(personalMode
                  ? { personal: true }
                  : {
                      provider:
                        messageChannel?.provider === 'openwa'
                          ? 'openwa'
                          : 'whapi',
                      // A new chat starts from the number named above.
                      start_channel_id: messageChannel?.id,
                    }),
              }),
        }),
      });

      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        const status = appStatus(res);
        const own = personalMode
          ? personalSendFailureKey(status, payload)
          : null;
        const reason = own
          ? t(own)
          : failureWords(new RequestError(status, payload));
        const down = downNumberOf(status, payload);
        if (down) refreshNumbers();
        const asked =
          !!down &&
          switching.ask(
            down.conversationId,
            down.channelId,
            { reason },
            switched?.refused
          );
        if (!asked) toast.error(t('toastMessageFailed', { reason }));
        return;
      }

      toast.success(t('toastMessageSent'));
      forgetNumberLoads();
      setMessageText('');
      setMessageDialogOpen(false);
      onSent?.();
    } catch (err) {
      toast.error(t('toastMessageFailed', { reason: failureWords(err) }));
    } finally {
      setSendingMessage(false);
    }
  }

  async function handleSendTemplate(
    template: MessageTemplate,
    values: TemplateSendValues
  ) {
    if (!contactId) return;
    setSendingTemplate(true);
    try {
      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // No conversation_id — the route find-or-creates one for this
          // contact, mirroring the inbox template-send payload otherwise.
          contact_id: contactId,
          message_type: 'template',
          template_name: template.name,
          template_language: template.language,
          template_id: template.id,
          template_message_params: {
            body: values.body,
            headerText: values.headerText,
            buttonParams: values.buttonParams,
          },
          template_params: values.body,
          // An approved template belongs on the Meta number — see the
          // note at the top of this file.
          provider: 'meta',
        }),
      });

      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        const reason = failureWords(new RequestError(res.status, payload));
        toast.error(t('toastTemplateFailed', { reason }));
        return;
      }

      // Accepted, not delivered: Meta may refuse it a moment later, and
      // that reason shows under the message in the chat.
      const chatId = payload?.conversation_id;
      toast.success(t('toastTemplateHandedOver', { name: template.name }), {
        duration: 10_000,
        ...(typeof chatId === 'string' && {
          action: {
            label: t('toastOpenChat'),
            onClick: () => router.push(`/inbox?c=${chatId}`),
          },
        }),
      });
      onSent?.();
    } catch (err) {
      toast.error(t('toastTemplateFailed', { reason: failureWords(err) }));
    } finally {
      setSendingTemplate(false);
    }
  }

  const dialogs = (
    <>
      {switching.question && (
        <SwitchNumberDialog
          question={switching.question}
          onNotNow={() => {
            const reason = switching.question?.resend?.reason ?? '';
            switching.close();
            toast.error(t('toastMessageFailed', { reason }));
          }}
          onSwitched={({ conversationId, refused }, to) => {
            switching.close();
            setMoved({ contactId, to });
            refreshNumbers();
            void handleSendMessage({ conversationId, refused });
          }}
        />
      )}
      {/* Hidden while the question is open, so two modal dialogs are never
          stacked; the typed text lives out here and comes back with it. */}
      <Dialog
        open={messageDialogOpen && !switching.question}
        onOpenChange={setMessageDialogOpen}
      >
        <DialogContent className="border-border bg-popover text-popover-foreground sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {t('messageDialog.title')}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {t('messageDialog.desc', { phone: contact?.phone ?? '' })}
              {personalMode && ` ${t('messageDialog.viaPersonal')}`}
              {!personalMode &&
                messageChannel &&
                ` ${t('messageDialog.via', { channel: channelName(messageChannel) })}`}
            </DialogDescription>
          </DialogHeader>
          {!personalMode && messageNotices.length > 0 && (
            <div className="overflow-hidden rounded-lg">
              <OutreachBanner notices={messageNotices} />
            </div>
          )}
          <Textarea
            value={messageText}
            onChange={(e) => setMessageText(e.target.value)}
            placeholder={t('messageDialog.placeholder')}
            rows={5}
            autoFocus
            // Enter sends, Shift+Enter makes a newline — the same reflex
            // the inbox composer trains.
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSendMessage();
              }
            }}
            className="border-border resize-none"
          />
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setMessageDialogOpen(false)}
              disabled={sendingMessage}
            >
              {t('messageDialog.cancel')}
            </Button>
            <Button
              onClick={() => void handleSendMessage()}
              disabled={!messageText.trim() || sendingMessage}
              className="bg-primary text-primary-foreground hover:bg-primary/90"
            >
              {sendingMessage ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Send className="size-4" />
              )}
              {t('messageDialog.send')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <TemplatePicker
        open={templatePickerOpen}
        onOpenChange={setTemplatePickerOpen}
        sendsFrom={contactTemplateSendsFrom(prediction)}
        onSelect={handleSendTemplate}
      />
    </>
  );

  return {
    openMessage: () => {
      setPersonalMode(false);
      setMessageDialogOpenedAt(Date.now());
      setMessageDialogOpen(true);
    },
    canMessagePersonal,
    openPersonalMessage: () => {
      setPersonalMode(true);
      setMessageDialogOpenedAt(Date.now());
      setMessageDialogOpen(true);
    },
    openTemplate: () => setTemplatePickerOpen(true),
    sendingMessage,
    sendingTemplate,
    dialogs,
  };
}

/** "Send message" (primary) and "Send template" (secondary). */
export function ContactOutreachButtons({
  outreach,
}: {
  outreach: ContactOutreachState;
}) {
  const t = useTranslations('Contacts.detailView');
  return (
    <>
      <Button
        size="sm"
        onClick={outreach.openMessage}
        disabled={outreach.sendingMessage}
        className="bg-primary text-primary-foreground hover:bg-primary/90"
      >
        {outreach.sendingMessage ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <MessageSquarePlus className="size-4" />
        )}
        {t('sendMessageBtn')}
      </Button>
      {outreach.canMessagePersonal && (
        <Button
          size="sm"
          variant="outline"
          onClick={outreach.openPersonalMessage}
          disabled={outreach.sendingMessage}
          className="border-border"
        >
          <MessageSquarePlus className="size-4" />
          {t('sendPersonalBtn')}
        </Button>
      )}
      <Button
        size="sm"
        variant="outline"
        onClick={outreach.openTemplate}
        disabled={outreach.sendingTemplate}
        className="border-border"
      >
        {outreach.sendingTemplate ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <LayoutTemplate className="size-4" />
        )}
        {t('sendTemplateBtn')}
      </Button>
    </>
  );
}

/** The caption naming the number each button will use; nothing until
 *  the account's numbers are loaded, or with none connected. */
export function ContactChannelHint({
  channels,
  prediction: { messageChannel, templateChannel },
}: {
  channels: readonly AccountNumber[] | null;
  prediction: SendChannelPrediction;
}) {
  const t = useTranslations('Contacts.detailView');
  if (!channels || channels.length === 0) return null;
  return (
    <p className="text-muted-foreground mt-2 text-xs">
      {messageChannel &&
        t('channelHint.message', { channel: channelName(messageChannel) })}
      {messageChannel && templateChannel && ' · '}
      {templateChannel &&
        t('channelHint.template', { channel: channelName(templateChannel) })}
    </p>
  );
}

/** The buttons and their dialogs together, for a host with no reason
 *  to mount them apart. */
export function ContactOutreach(props: ContactOutreachProps) {
  const outreach = useContactOutreach(props);
  return (
    <>
      <ContactOutreachButtons outreach={outreach} />
      {outreach.dialogs}
    </>
  );
}
