'use client';

// The customer page's header card: who the customer is, their chat tag
// and consent badges, and the actions this person may take
// (`headerActions`, from `customerAccess`). On a phone the secondary
// actions fold into the overflow menu.

import { Fragment, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  Building2,
  Check,
  Copy,
  LayoutTemplate,
  Loader2,
  Mail,
  MessageCircle,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Phone,
  Trash2,
  Undo2,
} from 'lucide-react';

import {
  ChatTagChip,
  OptedOutBadge,
} from '@/components/contacts/contact-badges';
import {
  ContactChannelHint,
  type ContactOutreachState,
} from '@/components/contacts/contact-outreach';
import { copyWithToast } from '@/components/context-menu/app-context-menu';
import {
  useContextMenuItems,
  type ContextMenuEntry,
} from '@/components/context-menu/registry';
import { DeleteContactsDialog } from '@/components/contacts/delete-contacts-dialog';
import { CallButton } from '@/components/pbx/call-button';
import { Button, buttonVariants } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { AccountNumber } from '@/hooks/use-whatsapp-numbers';
import type { CustomerAccess } from '@/lib/contacts/customer-access';
import { mailtoHref } from '@/lib/contacts/mailto';
import { deleteContacts } from '@/lib/contacts/delete-contacts';
import { reasonsText } from '@/lib/contacts/delete-preview';
import {
  headerActions,
  type HeaderAction,
} from '@/lib/contacts/customer-layout';
import type { SendChannelPrediction } from '@/lib/contacts/predict-send-channels';
import type { ConsentFields } from '@/lib/pbx/call-ui';
import { initials } from '@/lib/pbx/timeline';
import { createClient } from '@/lib/supabase/client';
import { cn } from '@/lib/utils';

export interface HeaderContact extends ConsentFields {
  id: string;
  name: string | null;
  company: string | null;
  phone: string | null;
  email: string | null;
}

export function CustomerHeader({
  contact,
  ownerName,
  conversationId,
  chip,
  access,
  outreach,
  channels,
  prediction,
  onEdit,
  canEdit = true,
  listPath = '/contacts',
  onDeleted,
  onOptOutCleared,
}: {
  contact: HeaderContact;
  ownerName: string | null;
  conversationId: string | null;
  chip: { label: string; color: string } | null;
  access: CustomerAccess;
  outreach: ContactOutreachState;
  channels: readonly AccountNumber[] | null;
  prediction: SendChannelPrediction;
  onEdit: () => void;
  /** False until this load's own basics landed: Edit shows, disabled. */
  canEdit?: boolean;
  /** Where delete returns to: the list this customer was opened from. */
  listPath?: string;
  /** After a delete, before leaving: drop what caches this contact. */
  onDeleted?: () => void;
  /** After an opt-out was cleared: read the customer again. */
  onOptOutCleared?: () => void;
}) {
  const tl = useTranslations('CustomerTimeline');
  const t = useTranslations('Contacts.detailView');
  const tp = useTranslations('Contacts.page');
  const td = useTranslations('Contacts.deleteDialog');
  const tj = useTranslations('Journeys.consent');
  const locale = useLocale();
  const router = useRouter();
  const [confirm, setConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyPhone = async () => {
    try {
      await navigator.clipboard.writeText(contact.phone ?? '');
    } catch {
      return void toast.error(t('copyFailed'));
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const actions = headerActions(access, {
    optedOut: !!contact.opted_out_at,
  });
  const title =
    contact.name || contact.company || contact.phone || t('unnamed');
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString(locale, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });

  const remove = async (ids: string[]) => {
    setDeleting(true);
    const res = await deleteContacts(createClient(), ids);
    setDeleting(false);
    const refused = res.refused[0];
    if (refused)
      return void toast.error(
        refused.legalHold
          ? tp('toastLegalHold')
          : td('toastRefused', {
              name: title,
              reason: reasonsText(refused, td, locale),
            })
      );
    if (res.failed.length > 0) return void toast.error(tp('toastFailedDelete'));
    if (res.deleted.length === 0)
      return void toast.error(tp('toastNotDeleted'));
    toast.success(tp('toastDeleted'));
    setConfirm(false);
    onDeleted?.();
    router.push(listPath);
  };

  // Through the server (POST .../opt-out/clear), which writes with this
  // person's own client: contacts_opt_out_guard (076) still decides.
  const clearOptOut = async () => {
    setConfirmClear(false);
    setClearing(true);
    let ok = false;
    let changed = false;
    try {
      // Only the stamp this page shows: a 409 means it changed since.
      const res = await fetch(
        `/api/contacts/${encodeURIComponent(contact.id)}/opt-out/clear`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expected_opted_out_at: contact.opted_out_at }),
        }
      );
      ok = res.ok;
      changed = res.status === 409;
    } catch {
      ok = false;
    }
    setClearing(false);
    if (changed) {
      toast.error(tp('clearOptOutChanged'));
      onOptOutCleared?.();
      return;
    }
    if (!ok) return void toast.error(tp('toastOptOutClearFailed'));
    toast.success(tp('toastOptOutCleared'));
    onOptOutCleared?.();
  };

  const button = (a: HeaderAction) => {
    switch (a) {
      case 'call':
        return (
          <CallButton
            key={a}
            contact={contact}
            conversationId={conversationId ?? undefined}
          />
        );
      case 'whatsapp':
        return conversationId ? (
          <Link
            key={a}
            href={`/inbox?c=${conversationId}`}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            <MessageCircle className="size-4" />
            {tl('whatsappButton')}
          </Link>
        ) : (
          <Button
            key={a}
            size="sm"
            variant="outline"
            disabled
            title={tl('noConversation')}
          >
            <MessageCircle className="size-4" />
            {tl('whatsappButton')}
          </Button>
        );
      case 'message':
        return (
          <Fragment key={a}>
            <Button
              size="sm"
              onClick={outreach.openMessage}
              disabled={outreach.sendingMessage}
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
              >
                <MessageSquarePlus className="size-4" />
                {t('sendPersonalBtn')}
              </Button>
            )}
          </Fragment>
        );
      case 'template':
        return (
          <Button
            key={a}
            size="sm"
            variant="outline"
            onClick={outreach.openTemplate}
            disabled={outreach.sendingTemplate}
          >
            {outreach.sendingTemplate ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <LayoutTemplate className="size-4" />
            )}
            {t('sendTemplateBtn')}
          </Button>
        );
      case 'edit':
        return (
          <Button
            key={a}
            size="sm"
            variant="outline"
            onClick={onEdit}
            disabled={!canEdit}
          >
            <Pencil className="size-4" />
            {t('actions.edit')}
          </Button>
        );
      default:
        return null;
    }
  };
  const item = (a: HeaderAction, phoneOnly: boolean) => {
    const cls = phoneOnly ? 'sm:hidden' : undefined;
    if (a === 'template')
      return (
        <DropdownMenuItem
          key={a}
          className={cls}
          onClick={outreach.openTemplate}
          disabled={outreach.sendingTemplate}
        >
          <LayoutTemplate className="size-4" />
          {t('sendTemplateBtn')}
        </DropdownMenuItem>
      );
    if (a === 'edit')
      return (
        <DropdownMenuItem
          key={a}
          className={cls}
          onClick={onEdit}
          disabled={!canEdit}
        >
          <Pencil className="size-4" />
          {t('actions.edit')}
        </DropdownMenuItem>
      );
    if (a === 'clearOptOut')
      return (
        <DropdownMenuItem
          key={a}
          onClick={() => setConfirmClear(true)}
          disabled={clearing}
        >
          {clearing ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Undo2 className="size-4" />
          )}
          {tp('clearOptOutAction')}
        </DropdownMenuItem>
      );
    return (
      <DropdownMenuItem
        key={a}
        variant="destructive"
        onClick={() => setConfirm(true)}
      >
        <Trash2 className="size-4" />
        {t('actions.delete')}
      </DropdownMenuItem>
    );
  };
  const hasMenu = actions.secondary.length + actions.menu.length > 0;

  // Right-click on the header: copying, plus what the page already
  // offers (the WhatsApp button, the Cases card's "Open lead").
  const tMenu = useTranslations('ContextMenu');
  const headerRef = useRef<HTMLElement>(null);
  useContextMenuItems(headerRef, (): ContextMenuEntry[] => {
    const copiedMsgs = {
      copied: tMenu('copied'),
      failed: tMenu('copyFailed'),
    };
    const items: ContextMenuEntry[] = [];
    const { phone, name } = contact;
    if (phone) {
      items.push({
        id: 'copyPhone',
        label: tMenu('conversation.copyPhone'),
        icon: Copy,
        onSelect: () => void copyWithToast(phone, copiedMsgs),
      });
    }
    if (name) {
      items.push({
        id: 'copyName',
        label: tMenu('conversation.copyName'),
        icon: Copy,
        onSelect: () => void copyWithToast(name, copiedMsgs),
      });
    }
    items.push(
      { type: 'separator' },
      {
        id: 'openChat',
        label: tMenu('conversation.open'),
        icon: MessageCircle,
        disabled: !conversationId,
        onSelect: () => router.push(`/inbox?c=${conversationId}`),
      }
    );
    return items;
  });

  return (
    <header
      ref={headerRef}
      className="border-border bg-card rounded-xl border p-4"
    >
      <div className="flex items-start gap-3 sm:gap-4">
        <div className="bg-primary/10 text-primary flex size-12 shrink-0 items-center justify-center rounded-xl text-base font-semibold">
          {initials(title)}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <h1 className="truncate text-xl font-bold">{title}</h1>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            {contact.company && contact.name && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <Building2 className="size-3.5 shrink-0" />
                <span className="truncate">{contact.company}</span>
              </span>
            )}
            {contact.phone && (
              <button
                type="button"
                onClick={() => void copyPhone()}
                aria-label={`${contact.phone}. ${t('copyPhone')}`}
                className="hover:text-primary inline-flex cursor-pointer items-center gap-1 transition-colors"
              >
                <Phone className="size-3.5" />
                <span dir="ltr">{contact.phone}</span>
                {copied ? (
                  <Check className="text-primary size-3" />
                ) : (
                  <Copy className="size-3" />
                )}
              </button>
            )}
            {contact.email && (
              <a
                href={mailtoHref(contact.email) ?? undefined}
                className="inline-flex min-w-0 items-center gap-1 hover:underline"
              >
                <Mail className="size-3.5 shrink-0" />
                <span className="truncate">{contact.email}</span>
              </a>
            )}
            {ownerName && <span>{tl('ownerRm', { name: ownerName })}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs">
            <span className="text-muted-foreground">{t('chatTag')}:</span>
            {chip ? (
              <ChatTagChip chip={chip} />
            ) : (
              <span className="text-muted-foreground italic">
                {t('noChatTag')}
              </span>
            )}
            {contact.opted_out_at && (
              <OptedOutBadge
                label={tp('optedOut')}
                hint={tp('optedOutHint', { date: day(contact.opted_out_at) })}
              />
            )}
            {contact.do_not_contact_at && (
              <span
                title={contact.do_not_contact_reason ?? undefined}
                className="border-destructive/40 bg-destructive/10 text-destructive inline-flex items-center rounded-full border px-1.5 text-xs leading-4 font-medium"
              >
                {tj('dnc')}
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {actions.bar.map(button)}
        {actions.secondary.map((a) => (
          <span key={a} className="hidden sm:contents">
            {button(a)}
          </span>
        ))}
        {hasMenu && (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={tl('moreActions')}
              className={cn(
                buttonVariants({ variant: 'outline', size: 'icon-sm' }),
                actions.menu.length === 0 && 'sm:hidden'
              )}
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              {actions.secondary.map((a) => item(a, true))}
              {actions.menu.map((a) => item(a, false))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {access.send && (
        <ContactChannelHint channels={channels} prediction={prediction} />
      )}
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title={tp('clearOptOutTitle')}
        description={tp('clearOptOutDesc', { name: title })}
        cancelLabel={tp('cancel')}
        confirmLabel={tp('clearOptOutConfirm')}
        onConfirm={() => void clearOptOut()}
      />
      <DeleteContactsDialog
        open={confirm}
        targets={[{ id: contact.id, name: title }]}
        deleting={deleting}
        onCancel={() => setConfirm(false)}
        onDelete={(ids) => void remove(ids)}
      />
    </header>
  );
}
