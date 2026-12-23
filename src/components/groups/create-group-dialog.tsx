'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CheckCircle2, Loader2 } from 'lucide-react';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useManagerNumbersToast } from '@/components/groups/manager-numbers-toast';
import { ManagersPicker } from '@/components/groups/managers-picker';
import { CreateOutcomePanel } from '@/components/groups/create-outcome-panel';
import { ConsentOverride } from '@/components/groups/consent-override';
import { MemberPicker } from '@/components/groups/member-picker';
import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import { useAuth } from '@/hooks/use-auth';
import {
  useAccountNumbers,
  useAllNumberAllocations,
  useNumberLoads,
  useMyNumberIds,
} from '@/hooks/use-whatsapp-numbers';
import { canEditSettings } from '@/lib/auth/roles';
import { canCreateGroupsOn, canSyncGroups } from '@/lib/groups/access';
import type { AddMembersSummary } from '@/lib/groups/group-page';
import type { ManagerNumbersReport } from '@/lib/groups/manager-numbers';
import { preselectGroupNumber } from '@/lib/groups/preselect-number';
import { GROUP_SETTINGS } from '@/lib/groups/types';
import {
  buildCreateBody,
  createErrorKey,
  createFailureKind,
  DEFAULT_TOGGLES,
  firstInvalidStep,
  formatWaId,
  GROUP_DESCRIPTION_MAX,
  GROUP_NAME_MAX,
  isCreatedButUnsaved,
  isWholeSync,
  parseSyncProblems,
  mergeMembers,
  nameLength,
  parseCreateResult,
  parsePhoneList,
  pickableManagers,
  summarizeResult,
  validateStep,
  WIZARD_STEPS,
  type ResultPerson,
  type ResultSummary,
  type WizardError,
  type WizardValues,
} from '@/lib/groups/ui';
import { usableNumbers } from '@/lib/whatsapp/channel-management';
import { cn } from '@/lib/utils';

type Phase =
  | { kind: 'form' }
  | { kind: 'creating' }
  // On WhatsApp but not saved here: terminal, a retry would make a second group.
  | { kind: 'unsaved'; syncing: boolean }
  // May exist already: the entries are kept, the way on is Check Groups.
  | { kind: 'unconfirmed' }
  // The server asks before a second group of the same name.
  | { kind: 'repeat' }
  | { kind: 'done'; groupId: string | null; summary: ResultSummary };

/**
 * New WhatsApp group (POST /api/whatsapp/groups) in three steps: number
 * and name, members, settings. Give it a new `key` each time it opens.
 */
export function CreateGroupDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After a create (with the new group's id) or a sync (null). */
  onCreated: (groupId: string | null) => void;
}) {
  const t = useTranslations('Groups.create');
  const toastNumbers = useManagerNumbersToast();
  const router = useRouter();
  const { user, accountRole, accountId } = useAuth();
  const numbers = useAccountNumbers(open);
  const allocations = useAllNumberAllocations();
  const myIds = useMyNumberIds();
  const { members: staff } = useWorkspaceMembers();
  const canSync = !!accountRole && canSyncGroups(accountRole);

  // Only the group-capable numbers (Whapi or company OpenWA, 208) this
  // person may send from (can_use_channel).
  const options = useMemo(
    () =>
      usableNumbers(
        (numbers ?? []).filter(canCreateGroupsOn),
        allocations ?? [],
        user?.id ?? null,
        !!accountRole && canEditSettings(accountRole)
      ),
    [numbers, allocations, user?.id, accountRole]
  );

  const [step, setStep] = useState(0);
  const [values, setValues] = useState<WizardValues>({
    channelId: null,
    name: '',
    description: '',
    contacts: [],
    typedText: '',
    toggles: DEFAULT_TOGGLES,
    managerIds: [],
  });
  const [error, setError] = useState<WizardError | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'form' });
  const set = <K extends keyof WizardValues>(k: K, v: WizardValues[K]) => {
    setValues((prev) => ({ ...prev, [k]: v }));
    setError(null);
  };

  // Preselect the number whose turn it is, else the one a new chat would
  // start from: one the person is allocated to, else the default, else the
  // oldest (pickChannelForUser); a connected one, then a Whapi one, first.
  const loads = useNumberLoads(open, '');
  const preselected = useMemo(
    () => preselectGroupNumber(options, myIds ?? [], loads)?.id ?? null,
    [options, myIds, loads]
  );
  const channelId = values.channelId ?? preselected;
  const current: WizardValues = { ...values, channelId };

  const typed = useMemo(
    () => parsePhoneList(values.typedText),
    [values.typedText]
  );
  const merged = useMemo(
    () => mergeMembers(values.contacts, typed),
    [values.contacts, typed]
  );

  const stepKey = WIZARD_STEPS[step];
  const next = () => {
    const e = validateStep(stepKey, current);
    if (e) return setError(e);
    setStep((s) => s + 1);
  };

  const submit = async (createAnother = false) => {
    const bad = firstInvalidStep(current);
    if (bad) {
      setStep(WIZARD_STEPS.indexOf(bad.step));
      return setError(bad.error);
    }
    setPhase({ kind: 'creating' });
    try {
      const res = await fetch('/api/whatsapp/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildCreateBody(current, createAnother)),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (isCreatedButUnsaved(json?.code)) {
          setPhase({ kind: 'unsaved', syncing: false });
          return;
        }
        const kind = createFailureKind(res.status, json?.code);
        if (kind !== 'refused') {
          setPhase({ kind });
          return;
        }
        toast.error(
          t('failed', { reason: t(`errors.${createErrorKey(json?.code)}`) })
        );
        setPhase({ kind: 'form' });
        return;
      }
      const result = parseCreateResult(json);
      toastNumbers((json as { numbers?: ManagerNumbersReport | null }).numbers);
      onCreated(result.groupId);
      setPhase({
        kind: 'done',
        groupId: result.groupId,
        summary: summarizeResult(result, merged.members),
      });
    } catch {
      // The request may have arrived: never an invitation to try again.
      setPhase({ kind: 'unconfirmed' });
    }
  };

  const syncNow = async () => {
    setPhase({ kind: 'unsaved', syncing: true });
    try {
      const res = await fetch('/api/whatsapp/groups/sync', { method: 'POST' });
      if (!res.ok) throw new Error(String(res.status));
      const problems = parseSyncProblems(await res.json().catch(() => null));
      onCreated(null);
      if (!isWholeSync(problems)) {
        // The new group may be among what was missed: not done yet.
        toast.warning(t('syncNowPartial'), { duration: 10_000 });
        setPhase({ kind: 'unsaved', syncing: false });
        return;
      }
      onOpenChange(false);
    } catch {
      toast.error(t('syncNowFailed'));
      setPhase({ kind: 'unsaved', syncing: false });
    }
  };

  const errorText = (e: WizardError) =>
    t(`errors.${e}`, { max: GROUP_NAME_MAX });

  return (
    <Dialog
      open={open}
      // A create in flight must not be dismissed half-way.
      onOpenChange={(o) => phase.kind !== 'creating' && onOpenChange(o)}
    >
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-lg"
        showCloseButton={phase.kind !== 'creating'}
      >
        <DialogHeader>
          <DialogTitle>
            {phase.kind === 'done'
              ? t('resultTitle')
              : phase.kind === 'unsaved'
                ? t('unsavedTitle')
                : phase.kind === 'unconfirmed'
                  ? t('unconfirmedTitle')
                  : t('title')}
          </DialogTitle>
          {phase.kind === 'form' && (
            <DialogDescription>
              {t('stepOf', { step: step + 1, total: WIZARD_STEPS.length })}
              {' · '}
              {t(`steps.${stepKey}`)}
            </DialogDescription>
          )}
        </DialogHeader>

        {phase.kind === 'creating' ? (
          <div className="flex flex-col items-center gap-3 py-10 text-center">
            <Loader2
              className="text-wa-green size-8 animate-spin"
              aria-hidden
            />
            <p className="font-medium">{t('creating')}</p>
            <p className="text-muted-foreground text-sm">{t('creatingHint')}</p>
          </div>
        ) : phase.kind === 'unsaved' ? (
          <div className="flex min-h-0 flex-1 flex-col gap-4">
            <div
              className="border-warning/30 bg-warning-soft text-foreground space-y-2 rounded-lg border p-3 text-sm"
              role="alert"
            >
              <p className="font-semibold">{t('unsavedHeadline')}</p>
              <p>{canSync ? t('unsavedAdmin') : t('unsavedOther')}</p>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={phase.syncing}
                onClick={() => onOpenChange(false)}
              >
                {t('done')}
              </Button>
              {canSync && (
                <Button
                  type="button"
                  disabled={phase.syncing}
                  onClick={() => void syncNow()}
                >
                  {phase.syncing && <Loader2 className="size-4 animate-spin" />}
                  {t('syncNow')}
                </Button>
              )}
            </DialogFooter>
          </div>
        ) : phase.kind === 'unconfirmed' || phase.kind === 'repeat' ? (
          <CreateOutcomePanel
            kind={phase.kind}
            onBack={() => setPhase({ kind: 'form' })}
            onCheck={() => {
              onCreated(null);
              onOpenChange(false);
            }}
            onCreateAnother={() => void submit(true)}
          />
        ) : phase.kind === 'done' ? (
          <ResultView
            summary={phase.summary}
            onOpen={
              phase.groupId
                ? () => {
                    onOpenChange(false);
                    router.push(`/groups/${phase.groupId}`);
                  }
                : null
            }
            onDone={() => onOpenChange(false)}
            groupId={phase.groupId}
          />
        ) : (
          <form
            className="flex min-h-0 flex-1 flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (step < WIZARD_STEPS.length - 1) next();
              else void submit();
            }}
          >
            <div className="-mx-1 min-h-0 flex-1 space-y-4 overflow-y-auto px-1">
              {stepKey === 'basics' && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="group-number">{t('number')}</Label>
                    {numbers && options.length === 0 ? (
                      <p className="text-muted-foreground text-sm">
                        {t('noNumbers')}
                      </p>
                    ) : (
                      <select
                        id="group-number"
                        className="border-input bg-card dark:bg-background h-9 w-full rounded-lg border px-2 text-sm"
                        value={channelId ?? ''}
                        onChange={(e) => set('channelId', e.target.value)}
                      >
                        {options.map((n) => (
                          <option key={n.id} value={n.id}>
                            {[n.label, n.waba_id].filter(Boolean).join(' · ') ||
                              n.phone_number_id}
                            {n.status !== 'connected'
                              ? ` (${t('disconnected')})`
                              : ''}
                          </option>
                        ))}
                      </select>
                    )}
                    <p className="text-muted-foreground text-xs">
                      {t('numberHint')}
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <Label htmlFor="group-name">{t('name')}</Label>
                      <span
                        className={cn(
                          'text-xs tabular-nums',
                          nameLength(values.name) > GROUP_NAME_MAX
                            ? 'text-destructive'
                            : 'text-muted-foreground'
                        )}
                      >
                        {t('nameCounter', {
                          count: nameLength(values.name),
                          max: GROUP_NAME_MAX,
                        })}
                      </span>
                    </div>
                    <Input
                      id="group-name"
                      value={values.name}
                      placeholder={t('namePlaceholder')}
                      onChange={(e) => set('name', e.target.value)}
                      autoFocus
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="group-description">
                      {t('description')}
                    </Label>
                    <Textarea
                      id="group-description"
                      rows={2}
                      maxLength={GROUP_DESCRIPTION_MAX}
                      value={values.description}
                      placeholder={t('descriptionPlaceholder')}
                      onChange={(e) => set('description', e.target.value)}
                    />
                  </div>
                </>
              )}

              {stepKey === 'members' && (
                <MemberPicker
                  accountId={accountId}
                  contacts={values.contacts}
                  typedText={values.typedText}
                  onContactsChange={(v) => set('contacts', v)}
                  onTypedTextChange={(v) => set('typedText', v)}
                  merged={merged}
                  typedInvalid={typed.filter((x) => !x.waId)}
                />
              )}

              {stepKey === 'settings' && (
                <>
                  {GROUP_SETTINGS.map((key) => (
                    <div
                      key={key}
                      className="flex items-start justify-between gap-3"
                    >
                      <div>
                        <Label htmlFor={`group-${key}`}>
                          {t(`toggles.${key}`)}
                        </Label>
                        <p className="text-muted-foreground text-xs">
                          {t(`toggleHints.${key}`)}
                        </p>
                      </div>
                      <Switch
                        id={`group-${key}`}
                        checked={values.toggles[key]}
                        onCheckedChange={(v) =>
                          set('toggles', { ...values.toggles, [key]: !!v })
                        }
                      />
                    </div>
                  ))}
                  <ManagersPicker
                    staff={pickableManagers(staff, user?.id)}
                    selected={values.managerIds}
                    onChange={(ids) => set('managerIds', ids)}
                  />
                </>
              )}
            </div>

            {error && (
              <p className="text-destructive text-sm" role="alert">
                {errorText(error)}
              </p>
            )}

            <DialogFooter>
              {step === 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => onOpenChange(false)}
                >
                  {t('cancel')}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setError(null);
                    setStep((s) => s - 1);
                  }}
                >
                  {t('back')}
                </Button>
              )}
              <Button
                type="submit"
                disabled={stepKey === 'basics' && options.length === 0}
              >
                {step < WIZARD_STEPS.length - 1 ? t('next') : t('submit')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ResultView({
  summary,
  onOpen,
  onDone,
  groupId,
}: {
  groupId: string | null;
  summary: ResultSummary;
  onOpen: (() => void) | null;
  onDone: () => void;
}) {
  const t = useTranslations('Groups.create');
  const [override, setOverride] = useState<AddMembersSummary | null>(null);
  const label = (p: ResultPerson) =>
    p.name ? `${p.name} (${formatWaId(p.waId)})` : formatWaId(p.waId);
  const warnings = summary.warnings;
  const pending = [
    ...summary.refused.map((p) => label(p)),
    ...summary.notAttempted.map(
      (p) => `${label(p)} · ${t('resultNotAttempted')}`
    ),
  ];
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="-mx-1 min-h-0 flex-1 space-y-4 overflow-y-auto px-1 text-sm">
        {summary.added.length === 0 ? (
          <p className="text-muted-foreground">{t('resultNone')}</p>
        ) : (
          <section className="space-y-1">
            <h3 className="text-wa-green flex items-center gap-1.5 font-semibold">
              <CheckCircle2 className="size-4" aria-hidden />
              {t('resultAdded', { count: summary.added.length })}
            </h3>
            <ul className="text-muted-foreground space-y-0.5">
              {summary.added.map((p) => (
                <li key={p.waId} className="truncate">
                  {label(p)}
                </li>
              ))}
            </ul>
          </section>
        )}
        {pending.length > 0 && (
          <section className="border-warning/30 bg-warning-soft text-foreground space-y-1 rounded-lg border p-3">
            <h3 className="font-semibold">
              {t('resultRefused', { count: pending.length })}
            </h3>
            <ul className="space-y-0.5">
              {pending.map((s) => (
                <li key={s} className="truncate">
                  {s}
                </li>
              ))}
            </ul>
            <p className="text-xs">{t('resultInviteNote')}</p>
          </section>
        )}
        {summary.skipped.length > 0 && (
          <section className="text-muted-foreground space-y-1">
            <h3 className="text-foreground font-semibold">
              {t('resultSkipped', { count: summary.skipped.length })}
            </h3>
            <ul className="space-y-0.5">
              {summary.skipped.map((p) => (
                <li key={p.waId} className="truncate">
                  {`${label(p)} · ${t(
                    p.reason === 'do_not_contact'
                      ? 'skippedDoNotContact'
                      : 'skippedOptedOut'
                  )}`}
                </li>
              ))}
            </ul>
            <p className="text-xs">{t('resultSkippedNote')}</p>
            {groupId && (
              <ConsentOverride
                groupId={groupId}
                skippedWaIds={
                  override
                    ? override.skipped
                    : summary.skipped.map((p) => p.waId)
                }
                onResult={setOverride}
              />
            )}
            {override && (
              <p className="text-foreground text-xs">
                {t('overrideResult', {
                  added: override.added.length,
                  refused: override.skipped.length + override.needInvite.length,
                })}
              </p>
            )}
          </section>
        )}
        {summary.invalid.length > 0 && (
          <section className="text-destructive space-y-1">
            <h3 className="font-semibold">
              {t('resultInvalid', { count: summary.invalid.length })}
            </h3>
            <ul className="space-y-0.5">
              {summary.invalid.map((p) => (
                <li key={p.waId} className="truncate">
                  {label(p)}
                </li>
              ))}
            </ul>
          </section>
        )}
        {warnings.length > 0 && (
          <section className="border-warning/30 bg-warning-soft text-foreground space-y-1 rounded-lg border p-3">
            <h3 className="font-semibold">{t('resultWarnings')}</h3>
            <ul className="list-disc space-y-0.5 ps-4">
              {warnings.map((w) => (
                <li key={w}>{t(`warnings.${w}`)}</li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          {t('done')}
        </Button>
        {onOpen && (
          <Button type="button" onClick={onOpen}>
            {t('openGroup')}
          </Button>
        )}
      </DialogFooter>
    </div>
  );
}
