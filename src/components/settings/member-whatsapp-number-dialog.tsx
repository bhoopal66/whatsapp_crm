'use client';

// ============================================================
// A member's personal WhatsApp number (Settings → Members), set by an
// owner or admin. Information only: nothing sends to it.
//
// The field is checked with the route's own rule
// (`memberWhatsappRequestPhone` over `validateContactPhone`) before a
// request; the route checks again and decides. Every refusal shows this
// screen's own wording, never the server's English text: the screen may
// be Arabic or Korean.
// ============================================================

import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Loader2, Phone, Trash2 } from 'lucide-react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PHONE_EXAMPLE } from '@/lib/contacts/phone-validation';
import {
  memberWhatsappDisplay,
  memberWhatsappRequestPhone,
} from '@/lib/settings/member-whatsapp-number';

export interface WhatsappNumberDialogMember {
  user_id: string;
  full_name: string | null;
  email?: string | null;
  whatsapp_number?: string | null;
}

export function MemberWhatsappNumberDialog({
  member,
  onClose,
  onSaved,
}: {
  /** The person whose number is being set; null closes the dialog. */
  member: WhatsappNumberDialogMember | null;
  onClose: () => void;
  /** The number as the server saved it: digits, or null once removed. */
  onSaved: (userId: string, phone: string | null) => void;
}) {
  const t = useTranslations('Settings.members.whatsappNumber');
  const [draft, setDraft] = useState(
    memberWhatsappDisplay(member?.whatsapp_number)
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The request in flight, so a reply can tell whether it still belongs
  // to what is on screen.
  const requestRef = useRef(0);

  // Every opening starts from that person's saved number (the same reset
  // as the details dialog: compare the person, not the object).
  const [shownId, setShownId] = useState<string | null>(
    member?.user_id ?? null
  );
  const memberId = member?.user_id ?? null;
  if (memberId !== shownId) {
    setShownId(memberId);
    if (member) {
      setDraft(memberWhatsappDisplay(member.whatsapp_number));
      setError(null);
    }
  }

  const hasSaved = !!member?.whatsapp_number;

  async function send(phone: string | null) {
    if (!member || submitting) return;
    const request = ++requestRef.current;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/account/members/${encodeURIComponent(member.user_id)}/whatsapp-number`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone }),
        }
      );
      const payload = await res.json().catch(() => ({}));
      if (request !== requestRef.current) return;
      if (!res.ok) {
        setError(res.status === 400 ? t('invalid') : t('failed'));
        return;
      }
      const saved =
        typeof payload?.phone === 'string'
          ? payload.phone
          : payload?.phone === null
            ? null
            : phone;
      onSaved(member.user_id, saved);
      toast.success(saved ? t('saved') : t('removed'));
      onClose();
    } catch {
      if (request === requestRef.current) setError(t('failed'));
    } finally {
      if (request === requestRef.current) setSubmitting(false);
    }
  }

  function handleSave() {
    const checked = memberWhatsappRequestPhone(draft);
    if (!checked.ok) {
      setError(t('invalid'));
      return;
    }
    // Blank with nothing saved: there is nothing to remove, so no request
    // and no "removed" message.
    if (checked.phone === null && !hasSaved) {
      close();
      return;
    }
    void send(checked.phone);
  }

  // While a save is in flight the dialog stays open, as the details
  // dialog does: closing would hide whether the change landed.
  function close() {
    if (submitting) return;
    requestRef.current++;
    onClose();
  }

  return (
    <Dialog
      open={member !== null}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent className="border-border bg-popover text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t('title')}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t('description', {
              name: member?.full_name || member?.email || '',
            })}
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-4 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            handleSave();
          }}
        >
          <div className="space-y-2">
            <Label
              htmlFor="member-whatsapp-number"
              className="text-muted-foreground"
            >
              {t('label')}
            </Label>
            <Input
              id="member-whatsapp-number"
              type="tel"
              dir="ltr"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
              }}
              placeholder={PHONE_EXAMPLE}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={error !== null}
              aria-describedby="member-whatsapp-number-hint"
              className="border-border text-foreground"
            />
            <p
              id="member-whatsapp-number-hint"
              className="text-muted-foreground text-xs"
            >
              {t('hint')}
            </p>
          </div>

          {error ? (
            <p
              role="alert"
              className="border-destructive/30 bg-destructive-soft text-destructive rounded-md border px-3 py-2 text-sm"
            >
              {error}
            </p>
          ) : null}
        </form>

        <DialogFooter>
          {hasSaved ? (
            <Button
              variant="ghost"
              onClick={() => void send(null)}
              disabled={submitting}
              className="text-destructive hover:text-destructive sm:me-auto"
            >
              <Trash2 className="size-4" />
              {t('remove')}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={close} disabled={submitting}>
            {t('cancel')}
          </Button>
          <Button
            onClick={handleSave}
            disabled={!member || submitting}
            className="bg-primary text-primary-foreground hover:bg-primary/90"
          >
            {submitting ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Phone className="size-4" />
            )}
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
