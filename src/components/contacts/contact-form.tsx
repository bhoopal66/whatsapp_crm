'use client';

import { useState, useEffect } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { toast } from 'sonner';
import type { Contact } from '@/types';
import {
  findExistingContact,
  isExactMatch,
  isUniqueViolation,
  type ExistingContact,
} from '@/lib/contacts/dedupe';
import {
  PHONE_EXAMPLE,
  validateContactPhone,
  validatePhoneToSave,
} from '@/lib/contacts/phone-validation';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogPortal,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Loader2, AlertTriangle, XIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTranslations } from 'next-intl';
import { useFailureWords } from '@/hooks/use-failure-words';
import { saveContactEdit } from '@/lib/contacts/contact-edit';
import { keepFloatingFormOpen } from '@/lib/contacts/floating-form';
import {
  contactFormMissing,
  contactNameRequired,
  initialContactPhone,
  isOnlyPhonePrefill,
  phoneAfterPaste,
} from '@/lib/contacts/new-contact';

interface ContactFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contact?: Contact | null;
  /** The number a new contact starts with (the caller's, from the
   *  incoming-call card). Ignored when editing. */
  initialPhone?: string | null;
  /** After a save, with the saved contact's id (null in the unlikely
   *  case the insert returned no row). */
  onSaved: (contactId: string | null) => void;
  /** Open an existing contact's detail view — used by the duplicate
   *  notice to jump to the contact that already owns this number. */
  onViewExisting?: (contactId: string) => void;
  /** Non-modal with no backdrop, and a press outside keeps it open: the
   *  incoming-call card's form, so Answer and Decline stay clickable
   *  beside it while what was typed stays. */
  floating?: boolean;
}

/**
 * DialogContent without its backdrop (keep the popup's classes in step
 * with src/components/ui/dialog.tsx): the backdrop covers the whole page
 * even when the dialog is not modal.
 */
function FloatingContent({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const t = useTranslations('Contacts.form');
  return (
    <DialogPortal>
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        data-floating-contact-form=""
        className={cn(
          'bg-popover text-popover-foreground ring-foreground/10 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl p-4 text-sm shadow-2xl ring-1 duration-100 outline-none sm:max-w-sm',
          className
        )}
      >
        {children}
        <DialogClose
          render={
            <Button
              variant="ghost"
              className="absolute end-2 top-2"
              size="icon-sm"
            />
          }
        >
          <XIcon />
          <span className="sr-only">{t('close')}</span>
        </DialogClose>
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

export function ContactForm({
  open,
  onOpenChange,
  contact,
  initialPhone,
  onSaved,
  onViewExisting,
  floating = false,
}: ContactFormProps) {
  const t = useTranslations('Contacts.form');
  const failureWords = useFailureWords();
  const supabase = createClient();
  const { accountId } = useAuth();
  const isEdit = !!contact;
  const nameRequired = contactNameRequired(isEdit, contact?.name);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [company, setCompany] = useState('');
  const [saving, setSaving] = useState(false);

  // Duplicate-phone detection for NEW contacts. `exact` (same digits)
  // hard-blocks the save; a fuzzy trunk-variant match only warns. The
  // DB unique index (migration 022) is the real backstop — this is the
  // friendly heads-up before we get there.
  const [dupMatch, setDupMatch] = useState<{
    contact: ExistingContact;
    exact: boolean;
  } | null>(null);

  useEffect(() => {
    if (open) {
      setName(contact?.name ?? '');
      // A new contact starts at "+971 5" (most are UAE mobiles), or at
      // the caller's number; the person can delete either.
      setPhone(
        contact ? (contact.phone ?? '') : initialContactPhone(initialPhone)
      );
      setEmail(contact?.email ?? '');
      setCompany(contact?.company ?? '');
      setDupMatch(null);
    }
  }, [open, contact, initialPhone]);

  // Look up an existing contact with this number (new contacts only).
  // Runs on blur so we don't query on every keystroke. It never disables
  // the submit button: that blur fires on mousedown, and a disabled button
  // swallows the click. A save racing the check ends in the unique-index
  // (23505) path below, which shows the same duplicate notice.
  async function checkDuplicate() {
    if (isEdit || !accountId) return;
    const typed = phone.trim();
    // Only the "+971 5" the form started with: nothing to look up (its
    // digits would match any number that ends in them).
    if (!typed || isOnlyPhonePrefill(typed)) {
      setDupMatch(null);
      return;
    }
    // Look up the number that will be stored ("+971 050…" is saved as
    // 97150…), so the exact/similar verdict matches what the save does.
    const checked = validateContactPhone(typed);
    const value = checked.ok ? checked.normalized : typed;
    try {
      const existing = await findExistingContact(supabase, accountId, value);
      setDupMatch(
        existing
          ? { contact: existing, exact: isExactMatch(existing, value) }
          : null
      );
    } catch (err) {
      // Only a warning ahead of the save; the unique index still refuses
      // a duplicate.
      console.error('[contact-form] duplicate check failed:', err);
      setDupMatch(null);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    const missing = contactFormMissing({
      isEdit,
      savedName: contact?.name,
      name,
      phone,
    });
    if (missing) {
      toast.error(t(missing === 'name' ? 'nameRequired' : 'phoneRequired'));
      return;
    }

    // A number without its country code (or cut short, or mangled by a
    // spreadsheet) is accepted by the gateway as 'sent' and reaches
    // nobody, so it is refused here. An edit that leaves the digits
    // alone is not re-checked: rows from inbound messages carry the
    // gateway's number, and a rename must not demand a phone fix.
    const checkedPhone = validatePhoneToSave(
      isEdit ? contact?.phone : null,
      phone
    );
    if (!checkedPhone.ok) {
      // `error` is the English sentence; the code is what translates.
      toast.error(
        checkedPhone.reason === 'required'
          ? t('phoneRequired')
          : t(`phoneError.${checkedPhone.reason}`, { example: PHONE_EXAMPLE })
      );
      return;
    }
    const phoneToSave = checkedPhone.phone;

    // Hard-block an exact duplicate on create (the DB unique index is
    // the real backstop; this avoids a round-trip + a raw error toast).
    if (!isEdit && dupMatch?.exact) {
      toast.error(t('toastConflict'));
      return;
    }

    setSaving(true);

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) throw new Error(t('notAuthenticated'));
      if (!accountId) throw new Error(t('profileNotLinked'));

      let contactId = contact?.id ?? null;

      if (contact) {
        const res = await saveContactEdit(
          supabase,
          contact,
          { name, phone, email, company },
          phoneToSave
        );
        if (res.kind === 'failed') throw res.error;
        if (res.kind === 'none') {
          toast.error(t('toastNotSaved'));
          return;
        }
        if (res.kind === 'unchanged') {
          onOpenChange(false);
          return;
        }
      } else {
        const { data, error } = await supabase
          .from('contacts')
          .insert({
            user_id: user.id,
            account_id: accountId,
            name: name.trim() || null,
            phone: phoneToSave,
            email: email.trim() || null,
            company: company.trim() || null,
            // Typed in by a person (migration 249).
            lead_source: 'manual',
          })
          .select('id')
          .maybeSingle();
        if (error) throw error;
        contactId = (data as { id: string } | null)?.id ?? null;
      }

      toast.success(isEdit ? t('toastSuccessEdit') : t('toastSuccessAdd'));
      onOpenChange(false);
      onSaved(contactId);
    } catch (err: unknown) {
      // The unique index (migration 022) rejects a duplicate phone that
      // slipped past the on-blur check (race, or a format that
      // normalizes equal). Surface it as the friendly duplicate notice
      // and, for new contacts, point the user at the existing record.
      if (isUniqueViolation(err)) {
        if (!isEdit && accountId) {
          let existing: ExistingContact | null;
          try {
            existing = await findExistingContact(
              supabase,
              accountId,
              phoneToSave
            );
          } catch (lookupErr) {
            console.error('[contact-form] lookup failed:', lookupErr);
            toast.error(t('toastConflict'));
            return;
          }
          if (existing) {
            setDupMatch({ contact: existing, exact: true });
            toast.error(t('toastConflict'));
            return;
          }
          // The index says this number is taken, but the lookup found
          // nothing — because contacts are only visible to whoever
          // created them or handles their chat (migration 043). So it
          // exists and belongs to a colleague. Saying "duplicate" and
          // then showing no duplicate is a dead end; name the reason
          // and the way out instead.
          toast.error(t('toastConflictHidden'));
          return;
        }
        toast.error(t('toastConflict'));
        return;
      }
      const message = failureWords(err, t('toastError'));
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  const Content = floating ? FloatingContent : DialogContent;
  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        const target = details.event?.target;
        if (
          !next &&
          keepFloatingFormOpen({
            floating,
            reason: details.reason,
            insideForm:
              target instanceof Element &&
              !!target.closest('[data-floating-contact-form]'),
          })
        ) {
          details.cancel();
          return;
        }
        onOpenChange(next);
      }}
      modal={!floating}
      disablePointerDismissal={floating}
    >
      <Content className="bg-popover border-border text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {isEdit ? t('editTitle') : t('addTitle')}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {isEdit ? t('editDesc') : t('addDesc')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="cf-name" className="text-muted-foreground">
              {t('nameLabel')}
              {nameRequired && (
                <>
                  {' '}
                  <span className="text-destructive">*</span>
                </>
              )}
            </Label>
            <Input
              id="cf-name"
              value={name}
              aria-required={nameRequired}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('namePlaceholder')}
              className="border-border text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="cf-phone" className="text-muted-foreground">
              {t('phoneLabel')} <span className="text-destructive">*</span>
            </Label>
            <Input
              id="cf-phone"
              inputMode="tel"
              dir="ltr"
              value={phone}
              aria-required
              onChange={(e) => {
                setPhone(e.target.value);
                if (dupMatch) setDupMatch(null);
              }}
              onFocus={(e) => {
                // Tabbing in selects the whole value, so the first key
                // would wipe the "+971 5": put the caret after it. A
                // click keeps the caret, or the selection, it made.
                const el = e.currentTarget;
                if (el.value && isOnlyPhonePrefill(el.value)) {
                  requestAnimationFrame(() => {
                    const end = el.value.length;
                    if (el.selectionStart === 0 && el.selectionEnd === end)
                      el.setSelectionRange(end, end);
                  });
                }
              }}
              onPaste={(e) => {
                // A whole number pasted over the prefix replaces it.
                const el = e.currentTarget;
                const next = phoneAfterPaste(
                  el.value,
                  e.clipboardData.getData('text'),
                  el.selectionStart ?? el.value.length,
                  el.selectionEnd ?? el.value.length
                );
                if (next === null) return;
                e.preventDefault();
                setPhone(next);
                if (dupMatch) setDupMatch(null);
              }}
              onBlur={checkDuplicate}
              placeholder={t('phonePlaceholder')}
              className="border-border text-foreground placeholder:text-muted-foreground"
            />
            {dupMatch ? (
              <div
                className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs ${
                  dupMatch.exact
                    ? 'border-destructive/30 bg-destructive-soft text-destructive'
                    : 'border-warning/30 bg-warning-soft text-warning'
                }`}
              >
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <div className="space-y-1">
                  <p>{dupMatch.exact ? t('dupExact') : t('dupSimilar')}</p>
                  {onViewExisting && (
                    <button
                      type="button"
                      onClick={() => onViewExisting(dupMatch.contact.id)}
                      className="font-medium underline underline-offset-2 hover:no-underline"
                    >
                      {t('viewExisting', {
                        name: dupMatch.contact.name || dupMatch.contact.phone,
                      })}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <p className="text-muted-foreground text-xs">{t('phoneHint')}</p>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="cf-email" className="text-muted-foreground">
              {t('emailLabel')}
            </Label>
            <Input
              id="cf-email"
              type="email"
              dir="ltr"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t('emailPlaceholder')}
              className="border-border text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="cf-company" className="text-muted-foreground">
              {t('companyLabel')}
            </Label>
            <Input
              id="cf-company"
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              placeholder={t('companyPlaceholder')}
              className="border-border text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <DialogFooter className="bg-popover border-border">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              disabled={saving || (!isEdit && !!dupMatch?.exact)}
              className="bg-primary hover:bg-primary/90 text-primary-foreground"
            >
              {saving && <Loader2 className="size-4 animate-spin" />}
              {isEdit ? t('update') : t('create')}
            </Button>
          </DialogFooter>
        </form>
      </Content>
    </Dialog>
  );
}
