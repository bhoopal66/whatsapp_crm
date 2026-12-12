'use client';

// ============================================================
// Edit a member's name, login email (migration 167) and personal
// WhatsApp number (migration 414) — Settings → Members.
//
// The form applies the route's own rules (`memberNameProblem` /
// `memberEmailProblem` over `normalizeMemberDetails`), so the two refuse the same input; GoTrue
// can still refuse an address another login holds (409). The database
// decides who may edit whose details (`authorize_member_details_change`);
// the roster shows the two fields only where `canEditIdentityOf` says it
// can pass in this workspace (`identityEditable`). Elsewhere (your own
// row, the superadmin's, a fellow admin's) the dialog holds the number
// alone, which a superadmin or admin may set on any member.
//
// A save sends only the edited fields, each with what was shown: the
// roster can be old, and an untouched email from it is not an edit.
// `planMemberDetailsSave` decides what that is. Name and email go first;
// the number follows only once they are saved. If the number then fails,
// the saved details are reported (so `member`, the baseline, moves to
// them and a retry sends the number alone, not a stale `expected_*`
// that would 409) and the dialog stays open. A refused number shows this
// screen's own wording, never the server's English text: the screen may
// be Arabic or Korean.
// ============================================================

import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Loader2, UserPen } from 'lucide-react';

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
import {
  MAX_MEMBER_NAME_LENGTH,
  memberEmailProblem,
  memberNameProblem,
} from '@/lib/account/member-details';
import { PHONE_EXAMPLE } from '@/lib/contacts/phone-validation';
import {
  memberNumberFailureKey,
  memberWhatsappProblem,
  planMemberDetailsSave,
  savedMemberNumber,
  type MemberDetailsSaveProblem,
} from '@/lib/settings/member-details-save';
import { memberWhatsappDisplay } from '@/lib/settings/member-whatsapp-number';

export interface DetailsDialogMember {
  user_id: string;
  full_name: string;
  email: string;
  /** Digits, no '+'; null when none is saved. */
  whatsapp_number: string | null;
}

/** The number's PUT: the saved digits, or the status it was refused
 *  with (null when no answer came). */
async function putMemberNumber(
  userId: string,
  phone: string | null
): Promise<
  { ok: true; digits: string | null } | { ok: false; status: number | null }
> {
  try {
    const res = await fetch(
      `/api/account/members/${encodeURIComponent(userId)}/whatsapp-number`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone }),
      }
    );
    const payload: unknown = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, digits: savedMemberNumber(payload, phone) };
  } catch {
    return { ok: false, status: null };
  }
}

export function MemberDetailsDialog({
  member,
  identityEditable,
  onClose,
  onSaved,
  onRefused,
}: {
  /** The person whose details are being edited, as saved now (the
   *  baseline); null closes the dialog. */
  member: DetailsDialogMember | null;
  /** Name and login email are shown and sent (`canEditIdentityOf`);
   *  otherwise only the WhatsApp number. */
  identityEditable: boolean;
  onClose: () => void;
  /** The details as the server saved them (also after a partial save). */
  onSaved: (member: DetailsDialogMember) => void;
  /** Refused by what is stored now (409): the roster may be old. */
  onRefused: () => void;
}) {
  const t = useTranslations('Settings.members.details');
  const [name, setName] = useState(member?.full_name ?? '');
  const [email, setEmail] = useState(member?.email ?? '');
  const [nameEdited, setNameEdited] = useState(false);
  const [emailEdited, setEmailEdited] = useState(false);
  const [whatsapp, setWhatsapp] = useState(
    memberWhatsappDisplay(member?.whatsapp_number)
  );
  const [whatsappEdited, setWhatsappEdited] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The request in flight, so a reply can tell whether it still belongs
  // to what is on screen.
  const requestRef = useRef(0);

  // Every opening starts from that person's saved details. The roster
  // passes a fresh object each render, so this compares the person, and
  // closing (null) in between makes reopening the same person reset too.
  // Closing leaves the fields alone so they don't blank mid-animation.
  const [shownId, setShownId] = useState<string | null>(
    member?.user_id ?? null
  );
  const memberId = member?.user_id ?? null;
  if (memberId !== shownId) {
    setShownId(memberId);
    if (member) {
      setName(member.full_name);
      setEmail(member.email);
      setWhatsapp(memberWhatsappDisplay(member.whatsapp_number));
      setNameEdited(false);
      setEmailEdited(false);
      setWhatsappEdited(false);
      setError(null);
    }
  }

  // A problem in a field that is not sent does not hold up the other.
  const plan = member
    ? planMemberDetailsSave(
        member,
        { full_name: name, email, whatsapp },
        identityEditable
      )
    : null;
  const canSubmit = !!plan && plan.canSave && !submitting;

  const details = plan?.details ?? { full_name: name, email };
  const nameProblem = nameEdited ? memberNameProblem(details.full_name) : null;
  const emailProblem = emailEdited ? memberEmailProblem(details.email) : null;
  const whatsappProblem = whatsappEdited
    ? memberWhatsappProblem(whatsapp)
    : null;

  async function handleSave() {
    if (!member || !plan || !canSubmit) return;
    const request = ++requestRef.current;
    setSubmitting(true);
    setError(null);
    try {
      let next: DetailsDialogMember = { ...member };
      if (plan.patch) {
        const res = await fetch(
          `/api/account/members/${encodeURIComponent(member.user_id)}/details`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(plan.patch),
          }
        );
        const payload = await res.json().catch(() => ({}));
        if (request !== requestRef.current) return;
        if (!res.ok) {
          if (res.status === 409) onRefused();
          setError(
            typeof payload?.error === 'string' ? payload.error : t('failed')
          );
          return;
        }
        next = {
          ...next,
          full_name:
            typeof payload?.member?.full_name === 'string'
              ? payload.member.full_name
              : details.full_name,
          email:
            typeof payload?.member?.email === 'string'
              ? payload.member.email
              : details.email,
        };
      }
      if (plan.number) {
        const put = await putMemberNumber(member.user_id, plan.number.phone);
        if (request !== requestRef.current) return;
        if (!put.ok) {
          // The details are saved: say so, so the baseline moves and a
          // retry sends the number alone.
          if (plan.patch) onSaved(next);
          setError(t(memberNumberFailureKey(put.status, !!plan.patch)));
          return;
        }
        next = { ...next, whatsapp_number: put.digits };
      }
      toast.success(t('done', { name: next.full_name || next.email || '' }));
      onSaved(next);
      onClose();
    } catch {
      if (request === requestRef.current) setError(t('failed'));
    } finally {
      if (request === requestRef.current) setSubmitting(false);
    }
  }

  // While a save is in flight the dialog stays open: closing it would
  // hide whether the change landed, and let its late reply speak for the
  // next person opened.
  function close() {
    if (submitting) return;
    requestRef.current++;
    onClose();
  }

  const problemText = (p: MemberDetailsSaveProblem) =>
    t(`problem.${p}`, { max: MAX_MEMBER_NAME_LENGTH });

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
            {t('title', { name: member?.full_name || member?.email || '' })}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {identityEditable
              ? t('description')
              : t('numberOnlyDescription', {
                  name: member?.full_name || member?.email || '',
                })}
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-4 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
        >
          {identityEditable ? (
            <>
              <div className="space-y-2">
                <Label
                  htmlFor="member-details-name"
                  className="text-muted-foreground"
                >
                  {t('nameLabel')}
                </Label>
                <Input
                  id="member-details-name"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setNameEdited(true);
                    setError(null);
                  }}
                  maxLength={MAX_MEMBER_NAME_LENGTH}
                  autoComplete="off"
                  aria-invalid={nameProblem !== null}
                  className="border-border text-foreground"
                />
                {nameProblem ? (
                  <p className="text-destructive text-xs">
                    {problemText(nameProblem)}
                  </p>
                ) : null}
              </div>

              <div className="space-y-2">
                <Label
                  htmlFor="member-details-email"
                  className="text-muted-foreground"
                >
                  {t('emailLabel')}
                </Label>
                <Input
                  id="member-details-email"
                  type="email"
                  dir="ltr"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setEmailEdited(true);
                    setError(null);
                  }}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={emailProblem !== null}
                  className="border-border text-foreground"
                />
                <p
                  className={
                    emailProblem
                      ? 'text-destructive text-xs'
                      : 'text-muted-foreground text-xs'
                  }
                >
                  {emailProblem ? problemText(emailProblem) : t('emailNote')}
                </p>
              </div>
            </>
          ) : null}

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <Label
                htmlFor="member-details-whatsapp"
                className="text-muted-foreground"
              >
                {t('whatsappLabel')}
              </Label>
              {member?.whatsapp_number && whatsapp.trim() ? (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  disabled={submitting}
                  onClick={() => {
                    setWhatsapp('');
                    setWhatsappEdited(true);
                    setError(null);
                  }}
                  className="text-destructive h-auto p-0 text-xs"
                >
                  {t('whatsappRemove')}
                </Button>
              ) : null}
            </div>
            <Input
              id="member-details-whatsapp"
              type="tel"
              dir="ltr"
              value={whatsapp}
              onChange={(e) => {
                setWhatsapp(e.target.value);
                setWhatsappEdited(true);
                setError(null);
              }}
              placeholder={PHONE_EXAMPLE}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={whatsappProblem !== null}
              aria-describedby="member-details-whatsapp-hint"
              className="border-border text-foreground"
            />
            <p
              id="member-details-whatsapp-hint"
              className={
                whatsappProblem
                  ? 'text-destructive text-xs'
                  : 'text-muted-foreground text-xs'
              }
            >
              {whatsappProblem
                ? problemText(whatsappProblem)
                : t('whatsappHint')}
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
          <Button variant="ghost" onClick={close} disabled={submitting}>
            {t('cancel')}
          </Button>
          <Button
            onClick={() => void handleSave()}
            disabled={!canSubmit}
            className="bg-primary text-primary-foreground hover:bg-primary/90"
          >
            {submitting ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <UserPen className="size-4" />
            )}
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
