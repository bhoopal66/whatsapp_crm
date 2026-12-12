'use client';

// ============================================================
// Add a person to this workspace (migration 083), in one step.
//
// Self-service signup no longer exists — /signup is gone — so this
// dialog is how a person gets into the CRM. One login can belong to
// several workspaces, so POST /api/account/members adds the email's
// existing login when there is one (ignoring the name and password sent
// with it) and otherwise creates a login with them. The dialog therefore
// asks for everything up front and submits once; the result step says
// which of the two happened. Department and team follow, as the saves
// the roster row and Settings → Teams make (lib/settings/add-person).
//
// The password is shown in plain text rather than masked: the admin
// is typing a credential they then have to relay to the person it
// belongs to, and a masked field they cannot read back invites typos
// that only surface as a failed login later. There is no password
// reset on this deployment (no outbound mail), which makes an
// unreadable typo expensive. It lives in this component's state only:
// never in a toast, a log, storage or a URL.
// ============================================================

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { MEMBERS_CACHE_KEY, invalidateCached } from '@/lib/client-cache';
import { useTranslations } from 'next-intl';
import { Copy, Loader2, RefreshCw, UserPlus } from 'lucide-react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PHONE_EXAMPLE } from '@/lib/contacts/phone-validation';
import { createRequestGuard } from '@/lib/request-guard';
import {
  ADDABLE_ROLES,
  MIN_PASSWORD_LENGTH,
  type AddableRole,
} from '@/lib/account/add-member';
import { MAX_MEMBER_NAME_LENGTH } from '@/lib/account/member-details';
import { DEPARTMENTS, type Department } from '@/lib/auth/departments';
import {
  addedPersonName,
  addPersonBody,
  addPersonProblems,
  canSubmitAddPerson,
  emptyAddPersonForm,
  isEmailHasLogin,
  nextAddPersonForm,
  parseTeams,
  runAddPersonFollowUps,
  wasLoginCreated,
  type AddPersonForm,
  type FollowUpResults,
  type LoginDetails,
  type TeamOption,
} from '@/lib/settings/add-person';
import { suggestPassword } from '@/lib/workspaces/form';
import type { AccountMember } from '@/types';
import { AddPersonResult } from './add-person-result';
import { invalidateTeamCaches } from './teams/team-caches';

interface CreateMemberDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (member: AccountMember) => void;
  /** Offered when the email has a login this admin may not add. */
  onInviteInstead?: () => void;
}

/** The Select's value for "no team": base-ui needs a non-empty string. */
const NO_TEAM = '__none__';

interface ResultState {
  name: string;
  created: boolean;
  login: LoginDetails;
  followUps: FollowUpResults;
  department: Department;
}

export function CreateMemberDialog({
  open,
  onOpenChange,
  onCreated,
  onInviteInstead,
}: CreateMemberDialogProps) {
  const t = useTranslations('Settings.createMember');
  const tRoles = useTranslations('Settings.roles');
  const tDept = useTranslations('Settings.departments');

  const [form, setForm] = useState<AddPersonForm>(() =>
    emptyAddPersonForm(suggestPassword())
  );
  const [touched, setTouched] = useState({
    name: false,
    email: false,
    whatsapp: false,
  });
  const [teams, setTeams] = useState<TeamOption[] | null>(null);
  const [error, setError] = useState<{
    text: string;
    inviteInstead: boolean;
  } | null>(null);
  const [result, setResult] = useState<ResultState | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const requests = useRef(createRequestGuard());
  const teamLoads = useRef(createRequestGuard());

  // The team picker lists this workspace's teams, read fresh each time
  // the dialog opens. A failed read hides the picker rather than offer
  // a list that may be wrong.
  useEffect(() => {
    if (!open) return;
    const load = teamLoads.current.begin();
    fetch('/api/account/teams', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (teamLoads.current.isCurrent(load)) setTeams(parseTeams(payload));
      })
      .catch(() => {
        if (teamLoads.current.isCurrent(load)) setTeams(null);
      });
  }, [open]);

  function update(patch: Partial<AddPersonForm>) {
    setForm((prev) => ({ ...prev, ...patch }));
    setError(null);
  }

  // Every way of closing (Cancel, Done, Esc, outside click) comes here:
  // the next person added must not inherit this one's details or
  // password, and an answer still in flight is dropped.
  function close() {
    requests.current.invalidate();
    teamLoads.current.invalidate();
    setForm(emptyAddPersonForm(suggestPassword()));
    setTouched({ name: false, email: false, whatsapp: false });
    setTeams(null);
    setError(null);
    setResult(null);
    setSubmitting(false);
    onOpenChange(false);
  }

  function addAnother() {
    setForm((prev) => nextAddPersonForm(prev, suggestPassword));
    setTouched({ name: false, email: false, whatsapp: false });
    setError(null);
    setResult(null);
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('copied'));
    } catch {
      // Most likely "not in a secure context" (http:// on a local IP);
      // the text is on screen to copy by hand.
      toast.error(t('clipboardBlocked'));
    }
  }

  const problems = addPersonProblems(form);
  const isGuest = form.role === 'bank_guest';
  const canSubmit = canSubmitAddPerson(form) && !submitting;
  const visibleTeams = !isGuest && teams && teams.length > 0 ? teams : null;

  async function handleCreate() {
    if (!canSubmit) return;
    const request = requests.current.begin();
    const submitted = form;
    const body = addPersonBody(submitted);
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/account/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => ({}));
      const stale = !requests.current.isCurrent(request);
      if (!res.ok) {
        if (stale) return;
        const text = payload?.error || t('failed');
        setError({
          text,
          inviteInstead:
            !!onInviteInstead && isEmailHasLogin(res.status, payload?.error),
        });
        toast.error(text);
        return;
      }

      const member = payload.member as AccountMember;
      // The inbox's assignee picker caches the member list; a person
      // added here has to show up there without a reload.
      invalidateCached(MEMBERS_CACHE_KEY);
      onCreated(member);

      // The person exists now; nothing below can undo that.
      const followUps = await runAddPersonFollowUps(
        (url, init) => fetch(url, init),
        submitted,
        member.user_id
      );
      if (followUps.teamChanged) invalidateTeamCaches();
      // The roster was read before the department or team was saved.
      if (
        followUps.department === 'done' ||
        followUps.teamChanged ||
        followUps.whatsapp === 'done'
      ) {
        onCreated(member);
      }

      // Answered after the dialog was closed (or reopened): the person
      // exists and the list is told, but this form is not touched.
      if (!requests.current.isCurrent(request)) return;
      const created = wasLoginCreated(payload);
      setResult({
        name: addedPersonName(created, member, body),
        created,
        login: {
          signInUrl: `${window.location.origin}/login`,
          email: member.email || body.email,
          password: submitted.password,
        },
        followUps,
        department: submitted.department,
      });
    } catch {
      if (requests.current.isCurrent(request)) {
        setError({ text: t('failed'), inviteInstead: false });
        toast.error(t('failed'));
      }
    } finally {
      if (requests.current.isCurrent(request)) setSubmitting(false);
    }
  }

  const nameError = touched.name ? problems.name : null;
  const emailError = touched.email ? problems.email : null;
  const whatsappError = touched.whatsapp ? problems.whatsapp : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          onOpenChange(next);
          return;
        }
        // Esc and a click outside do nothing while the add is running:
        // the answer carries the only showing of a new login's password,
        // and closing now would add the person and drop it unseen.
        if (!submitting) close();
      }}
    >
      <DialogContent className="border-border bg-popover text-popover-foreground sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t('dialogTitle')}
          </DialogTitle>
          {result ? null : (
            <DialogDescription className="text-muted-foreground">
              {t('dialogDesc')}
            </DialogDescription>
          )}
        </DialogHeader>

        {result ? (
          <>
            <AddPersonResult
              name={result.name}
              created={result.created}
              login={result.login}
              followUps={result.followUps}
              department={result.department}
              onCopy={(text) => void copy(text)}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={addAnother}>
                <UserPlus className="size-4" />
                {t('addAnother')}
              </Button>
              <Button type="button" onClick={close}>
                {t('done')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="grid gap-4"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void handleCreate();
            }}
          >
            <div className="space-y-4 py-2">
              <div className="space-y-2">
                <Label
                  htmlFor="create-member-name"
                  className="text-muted-foreground"
                >
                  {t('nameLabel')}
                  <span aria-hidden="true" className="text-destructive">
                    *
                  </span>
                </Label>
                <Input
                  id="create-member-name"
                  value={form.fullName}
                  onChange={(e) => update({ fullName: e.target.value })}
                  onBlur={() => setTouched((p) => ({ ...p, name: true }))}
                  placeholder={t('namePlaceholder')}
                  autoComplete="off"
                  autoFocus
                  required
                  aria-required="true"
                  aria-invalid={nameError ? true : undefined}
                  aria-describedby={
                    nameError ? 'create-member-name-error' : undefined
                  }
                  disabled={submitting}
                  className="border-border text-foreground"
                />
                {nameError ? (
                  <p
                    id="create-member-name-error"
                    className="text-destructive text-xs"
                  >
                    {nameError === 'nameTooLong'
                      ? t('nameTooLong', { max: MAX_MEMBER_NAME_LENGTH })
                      : t('nameRequired')}
                  </p>
                ) : null}
              </div>

              <div className="space-y-2">
                <Label
                  htmlFor="create-member-email"
                  className="text-muted-foreground"
                >
                  {t('emailLabel')}
                  <span aria-hidden="true" className="text-destructive">
                    *
                  </span>
                </Label>
                <Input
                  id="create-member-email"
                  type="email"
                  dir="ltr"
                  value={form.email}
                  onChange={(e) => update({ email: e.target.value })}
                  onBlur={() => setTouched((p) => ({ ...p, email: true }))}
                  placeholder={t('emailPlaceholder')}
                  autoComplete="off"
                  required
                  aria-required="true"
                  aria-invalid={emailError ? true : undefined}
                  aria-describedby={
                    emailError ? 'create-member-email-error' : undefined
                  }
                  disabled={submitting}
                  className="border-border text-foreground"
                />
                {emailError ? (
                  <p
                    id="create-member-email-error"
                    className="text-destructive text-xs"
                  >
                    {emailError === 'emailRequired'
                      ? t('emailRequired')
                      : t('emailInvalid')}
                  </p>
                ) : null}
              </div>

              <div className="space-y-2">
                <Label
                  htmlFor="create-member-whatsapp"
                  className="text-muted-foreground"
                >
                  {t('whatsappLabel')}
                </Label>
                <Input
                  id="create-member-whatsapp"
                  type="tel"
                  dir="ltr"
                  value={form.whatsappNumber}
                  onChange={(e) => update({ whatsappNumber: e.target.value })}
                  onBlur={() => setTouched((p) => ({ ...p, whatsapp: true }))}
                  placeholder={PHONE_EXAMPLE}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={whatsappError ? true : undefined}
                  aria-describedby={
                    whatsappError
                      ? 'create-member-whatsapp-error'
                      : 'create-member-whatsapp-hint'
                  }
                  disabled={submitting}
                  className="border-border text-foreground"
                />
                {whatsappError ? (
                  <p
                    id="create-member-whatsapp-error"
                    className="text-destructive text-xs"
                  >
                    {t('whatsappInvalid')}
                  </p>
                ) : (
                  <p
                    id="create-member-whatsapp-hint"
                    className="text-muted-foreground text-xs"
                  >
                    {t('whatsappHint')}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label
                  id="create-member-role-label"
                  className="text-muted-foreground"
                >
                  {t('roleLabel')}
                </Label>
                <Select
                  value={form.role}
                  onValueChange={(v) => v && update({ role: v as AddableRole })}
                  disabled={submitting}
                >
                  <SelectTrigger
                    className="border-border text-foreground w-full"
                    aria-labelledby="create-member-role-label"
                  >
                    <SelectValue>{tRoles(form.role)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {ADDABLE_ROLES.map((r) => (
                      <SelectItem key={r} value={r}>
                        {tRoles(r)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-muted-foreground text-xs">
                  {tRoles(`${form.role}Hint`)}
                </p>
              </div>

              {isGuest ? (
                <div className="space-y-2">
                  <Label
                    htmlFor="create-member-bank"
                    className="text-muted-foreground"
                  >
                    {t('bankCodeLabel')}
                    <span aria-hidden="true" className="text-destructive">
                      *
                    </span>
                  </Label>
                  <Input
                    id="create-member-bank"
                    value={form.bankCode}
                    onChange={(e) => update({ bankCode: e.target.value })}
                    placeholder={t('bankCodePlaceholder')}
                    aria-required="true"
                    aria-describedby={
                      problems.bank ? 'create-member-bank-hint' : undefined
                    }
                    disabled={submitting}
                    className="border-border text-foreground"
                  />
                  {problems.bank ? (
                    <p
                      id="create-member-bank-hint"
                      className="text-muted-foreground text-xs"
                    >
                      {t('bankCodeRequired')}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="grid gap-4 sm:grid-cols-2">
                  {visibleTeams ? (
                    <div className="min-w-0 space-y-2">
                      <Label
                        id="create-member-team-label"
                        className="text-muted-foreground"
                      >
                        {t('teamLabel')}
                      </Label>
                      <Select
                        value={form.teamId ?? NO_TEAM}
                        onValueChange={(v) =>
                          update({ teamId: !v || v === NO_TEAM ? null : v })
                        }
                        disabled={submitting}
                      >
                        <SelectTrigger
                          className="border-border text-foreground w-full"
                          aria-labelledby="create-member-team-label"
                        >
                          <SelectValue>
                            {visibleTeams.find((x) => x.id === form.teamId)
                              ?.name ?? t('teamNone')}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_TEAM}>
                            {t('teamNone')}
                          </SelectItem>
                          {visibleTeams.map((team) => (
                            <SelectItem key={team.id} value={team.id}>
                              {team.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}

                  <div className="min-w-0 space-y-2">
                    <Label
                      id="create-member-department-label"
                      className="text-muted-foreground"
                    >
                      {t('departmentLabel')}
                    </Label>
                    <Select
                      value={form.department}
                      onValueChange={(v) =>
                        v && update({ department: v as Department })
                      }
                      disabled={submitting}
                    >
                      <SelectTrigger
                        className="border-border text-foreground w-full"
                        aria-labelledby="create-member-department-label"
                      >
                        <SelectValue>
                          {tDept(`names.${form.department}`)}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {DEPARTMENTS.map((d) => (
                          <SelectItem key={d} value={d}>
                            {tDept(`names.${d}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <Label
                  htmlFor="create-member-password"
                  className="text-muted-foreground"
                >
                  {t('passwordLabel')}
                  <span aria-hidden="true" className="text-destructive">
                    *
                  </span>
                </Label>
                <div className="flex gap-2">
                  <Input
                    id="create-member-password"
                    dir="ltr"
                    value={form.password}
                    onChange={(e) => update({ password: e.target.value })}
                    autoComplete="off"
                    spellCheck={false}
                    aria-required="true"
                    aria-invalid={problems.password ? true : undefined}
                    aria-describedby="create-member-password-hint"
                    disabled={submitting}
                    className="border-border text-foreground min-w-0 font-mono"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={() => update({ password: suggestPassword() })}
                    title={t('regenerate')}
                    aria-label={t('regenerate')}
                    disabled={submitting}
                    className="border-border shrink-0"
                  >
                    <RefreshCw className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={() => void copy(form.password)}
                    title={t('copy')}
                    aria-label={t('copy')}
                    disabled={submitting || !form.password}
                    className="border-border shrink-0"
                  >
                    <Copy className="size-4" />
                  </Button>
                </div>
                <p
                  id="create-member-password-hint"
                  className={
                    problems.password
                      ? 'text-destructive text-xs'
                      : 'text-muted-foreground text-xs'
                  }
                >
                  {t('passwordHint', { min: MIN_PASSWORD_LENGTH })}
                </p>
              </div>

              {error ? (
                <div
                  role="alert"
                  className="border-destructive/30 bg-destructive-soft text-destructive space-y-2 rounded-lg border px-3 py-2 text-sm"
                >
                  <p>{error.text}</p>
                  {error.inviteInstead && onInviteInstead ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        close();
                        onInviteInstead();
                      }}
                    >
                      {t('inviteInstead')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={close}
                disabled={submitting}
              >
                {t('cancel')}
              </Button>
              <Button
                type="submit"
                disabled={!canSubmit}
                className="bg-primary text-primary-foreground hover:bg-primary/90"
              >
                {submitting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <UserPlus className="size-4" />
                )}
                {t('submit')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
