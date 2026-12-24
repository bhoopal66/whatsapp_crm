'use client';

import { useState, useEffect, useRef, useId } from 'react';
import Link from 'next/link';
import { useStageLabel } from '@/hooks/use-stage-label';
import { deleteRows, updateRow } from '@/lib/supabase/changed-rows';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { CURRENCIES } from '@/lib/currency';
import { useCan } from '@/hooks/use-can';
import { assignableOwners, dealOwnerChoices } from '@/lib/pipelines/owner';
import {
  dealEditsWithStatus,
  dealFormDirty,
  dealRow,
  saveDealEdit,
  shouldFillDealForm,
  type DealInputs,
} from '@/lib/pipelines/deal-edit';
import { useDealPeople } from './use-deal-people';
import { ContactPicker, type ContactOption } from './contact-picker';
import { ActivityLog } from './activity-log';
import { DealPeople } from './deal-people';
import { DealQualification } from './deal-qualification';
import { FORECAST_CATEGORIES } from '@/lib/pipelines/forecast';
import { DealRoomLinks } from '@/components/deal-rooms/room-links';
import { prefillFromDeal } from '@/lib/deal-rooms/entry';
import {
  LOST_NOTE_MAX,
  LOST_REASONS,
  NEXT_STEP_MAX,
  isLostReason,
  normaliseLoss,
  type LostReason,
} from '@/lib/pipelines/next-step';
import type { Conversation, DealStatus, PipelineStage } from '@/types';
import type { BoardDeal } from '@/lib/pipelines/board-deal';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Check,
  X,
  Trash2,
  MessageSquare,
  DollarSign,
  Loader2,
} from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

interface DealFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  deal?: BoardDeal | null;
  pipelineId: string;
  stages: PipelineStage[];
  defaultStageId?: string;
  onSaved: () => void;
}

export function DealForm({
  open,
  onOpenChange,
  deal,
  pipelineId,
  stages,
  defaultStageId,
  onSaved,
}: DealFormProps) {
  const t = useTranslations('Pipelines.form');
  const formId = useId();
  const showStage = useStageLabel();
  const supabase = createClient();
  const { accountId, defaultCurrency } = useAuth();

  const [title, setTitle] = useState('');
  const [value, setValue] = useState('');
  const [currency, setCurrency] = useState(defaultCurrency);
  const [contactId, setContactId] = useState('');
  // What the picker displays for `contactId` — the deal's embedded
  // contact when editing, the picked row otherwise.
  const [selectedContact, setSelectedContact] = useState<ContactOption | null>(
    null
  );
  const [stageId, setStageId] = useState('');
  const [assignedTo, setAssignedTo] = useState('');
  const [expectedCloseDate, setExpectedCloseDate] = useState('');
  const [notes, setNotes] = useState('');
  const [nextStep, setNextStep] = useState('');
  const [nextStepDue, setNextStepDue] = useState('');
  const [forecastCategory, setForecastCategory] = useState('');
  // Marking a deal lost asks why first (migration 461); null: not asking.
  const [losing, setLosing] = useState<{
    reason: LostReason | '';
    note: string;
  } | null>(null);

  // Members are read once the sheet is open (cached, shared with the
  // inbox's assign dropdown). Only people this member may own deals
  // for are offered (migration 080): an admin anyone, a team leader
  // themselves and their teammates, anyone else only themselves.
  const people = useDealPeople(open);
  const myProfileId = useAuth().profile?.id ?? '';
  const owners = assignableOwners(people);
  const canWrite = useCan('send-messages');
  const [linkedConversation, setLinkedConversation] =
    useState<Conversation | null>(null);

  const [saving, setSaving] = useState(false);
  const [statusAction, setStatusAction] = useState<DealStatus | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const typed: DealInputs = {
    title,
    value,
    currency,
    contactId,
    stageId,
    assignedTo,
    expectedCloseDate,
    notes,
    nextStep,
    nextStepDue,
    forecastCategory,
  };
  // What the form was filled with: an edit sends the difference.
  const filled = useRef<DealInputs | null>(null);
  // Which deal it was filled for; null while the sheet is closed.
  const filledFor = useRef<string | null>(null);
  const dirty = useRef(false);
  // Runs before the fill below, so that reads this render's answer. An
  // open loss panel counts as typed: a refill would close it.
  useEffect(() => {
    dirty.current =
      losing !== null ||
      (filled.current !== null && dealFormDirty(filled.current, typed));
  });

  // Fill the form when the sheet opens, and again when its input props
  // change, but never over what the person has typed: a board refresh
  // hands new `stages` to an open form. This is a legitimate prop-driven
  // sync; the rule is over-cautious here, hence the block-level disable.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!open) {
      filledFor.current = null;
      return;
    }
    const showing = deal?.id ?? 'new';
    if (!shouldFillDealForm(filledFor.current, showing, dirty.current)) return;
    setConfirmDelete(false);
    setLosing(null);
    const next: DealInputs = deal
      ? {
          title: deal.title,
          value: String(deal.value ?? ''),
          currency: deal.currency || defaultCurrency,
          // contact_id is nullable when the contact has been deleted
          // (migration 004: ON DELETE SET NULL). "" means "no selection".
          contactId: deal.contact_id ?? '',
          stageId: deal.stage_id,
          assignedTo: deal.assigned_to ?? '',
          expectedCloseDate: deal.expected_close_date ?? '',
          notes: deal.notes ?? '',
          nextStep: deal.next_step ?? '',
          nextStepDue: deal.next_step_due ?? '',
          forecastCategory: deal.forecast_category ?? '',
        }
      : {
          title: '',
          value: '',
          currency: defaultCurrency,
          contactId: '',
          stageId: defaultStageId || stages[0]?.id || '',
          // A new deal is the creator's own unless they hand it on.
          assignedTo: myProfileId,
          expectedCloseDate: '',
          notes: '',
          nextStep: '',
          nextStepDue: '',
          forecastCategory: '',
        };
    filled.current = next;
    filledFor.current = showing;
    setTitle(next.title);
    setValue(next.value);
    setCurrency(next.currency);
    setContactId(next.contactId);
    setSelectedContact(
      deal?.contact_id && deal.contact
        ? {
            id: deal.contact.id,
            name: deal.contact.name ?? null,
            phone: deal.contact.phone,
          }
        : null
    );
    setStageId(next.stageId);
    setAssignedTo(next.assignedTo);
    setExpectedCloseDate(next.expectedCloseDate);
    setNotes(next.notes);
    setNextStep(next.nextStep);
    setNextStepDue(next.nextStepDue);
    setForecastCategory(next.forecastCategory);
  }, [open, deal, defaultStageId, stages, defaultCurrency, myProfileId]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // Fetch linked conversation for the selected contact (newest open one).
  // Clearing on no-selection is sync with prop state; the populated
  // case runs setLinkedConversation inside the async fetch callback.
  useEffect(() => {
    if (!open || !contactId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLinkedConversation(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from('conversations')
        .select('*')
        .eq('contact_id', contactId)
        .is('personal_owner_id', null)
        .order('last_message_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (cancelled) return;
      setLinkedConversation((data as Conversation | null) ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, contactId, supabase]);

  async function handleSave() {
    if (!title.trim() || !contactId || !stageId) {
      toast.error(t('toastRequired'));
      return;
    }
    setSaving(true);

    if (deal) {
      const res = await saveDealEdit(
        supabase,
        deal.id,
        filled.current ?? typed,
        typed,
        pipelineId
      );
      if (res.kind === 'unchanged') {
        setSaving(false);
        onOpenChange(false);
        return;
      }
      if (res.kind !== 'changed') {
        toast.error(
          t(res.kind === 'none' ? 'toastNotSaved' : 'toastFailedSave')
        );
        setSaving(false);
        return;
      }
    } else {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        toast.error(t('toastNotSignedIn'));
        setSaving(false);
        return;
      }
      if (!accountId) {
        toast.error(t('toastNotLinked'));
        setSaving(false);
        return;
      }
      const { error } = await supabase.from('deals').insert({
        ...dealRow(typed, pipelineId),
        user_id: user.id,
        account_id: accountId,
        status: 'open',
      });
      if (error) {
        toast.error(t('toastFailedCreate'));
        setSaving(false);
        return;
      }
    }

    setSaving(false);
    toast.success(deal ? t('toastUpdated') : t('toastCreated'));
    onOpenChange(false);
    onSaved();
  }

  async function handleStatusChange(
    status: DealStatus,
    loss?: { reason: LostReason | ''; note: string }
  ) {
    if (!deal) return;
    const edits = dealEditsWithStatus(
      filled.current ?? typed,
      typed,
      pipelineId
    );
    if (!edits) {
      toast.error(t('toastRequired'));
      return;
    }
    setStatusAction(status);
    // 461 keeps a reason only on a lost deal and clears it on reopening.
    const res = await updateRow(supabase, 'deals', deal.id, {
      ...edits,
      status,
      ...(status === 'lost'
        ? normaliseLoss('lost', loss?.reason, loss?.note)
        : {}),
    });
    setStatusAction(null);
    if (res.kind !== 'changed') {
      toast.error(
        t(res.kind === 'none' ? 'toastNotSaved' : 'toastFailedStatus')
      );
      return;
    }
    setLosing(null);
    toast.success(
      status === 'won'
        ? t('toastMarkedWon')
        : status === 'lost'
          ? t('toastMarkedLost')
          : t('toastReopened')
    );
    onOpenChange(false);
    onSaved();
  }

  async function handleDelete() {
    if (!deal) return;
    setDeleting(true);
    const res = await deleteRows(supabase, 'deals', [deal.id]);
    setDeleting(false);
    if (res.kind !== 'changed') {
      toast.error(
        t(res.kind === 'none' ? 'toastNotDeleted' : 'toastFailedDelete')
      );
      return;
    }
    toast.success(t('toastDeleted'));
    setConfirmDelete(false);
    onOpenChange(false);
    onSaved();
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="bg-popover border-border text-popover-foreground w-full p-0 sm:max-w-lg"
      >
        <div className="flex h-full flex-col">
          <SheetHeader className="border-border/50 border-b p-4">
            <SheetTitle className="text-popover-foreground">
              {deal ? t('editDeal') : t('newDeal')}
            </SheetTitle>
          </SheetHeader>

          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            <div className="grid gap-2">
              <Label
                htmlFor={`${formId}-title`}
                className="text-muted-foreground"
              >
                {t('title')}
              </Label>
              <Input
                id={`${formId}-title`}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('titlePlaceholder')}
                className="border-border text-foreground"
              />
            </div>

            <div className="grid gap-2">
              <Label
                id={`${formId}-contact-label`}
                className="text-muted-foreground"
              >
                {t('contact')}
              </Label>
              <ContactPicker
                labelledBy={`${formId}-contact-label`}
                selected={selectedContact}
                onChange={(c) => {
                  setSelectedContact(c);
                  setContactId(c?.id ?? '');
                }}
                placeholder={t('selectContact')}
              />

              {linkedConversation && (
                <Link
                  href="/inbox"
                  className="bg-primary/10 text-primary hover:bg-primary/20 mt-1 inline-flex items-center gap-1.5 self-start rounded-md px-2 py-1 text-xs"
                >
                  <MessageSquare className="h-3 w-3" />
                  {t('linkToConversation')}
                </Link>
              )}
            </div>

            <div className="grid grid-cols-[1fr_110px] gap-3">
              <div className="grid gap-2">
                <Label
                  htmlFor={`${formId}-value`}
                  className="text-muted-foreground"
                >
                  {t('value')}
                </Label>
                <div className="relative">
                  <DollarSign className="text-muted-foreground absolute start-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2" />
                  <Input
                    id={`${formId}-value`}
                    type="number"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    placeholder="0"
                    className="border-border text-foreground ps-7"
                  />
                </div>
              </div>
              <div className="grid gap-2">
                <Label
                  htmlFor={`${formId}-currency`}
                  className="text-muted-foreground"
                >
                  {t('currency')}
                </Label>
                <select
                  id={`${formId}-currency`}
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  className="border-border bg-card dark:bg-muted text-foreground focus:border-primary h-9 w-full rounded-lg border px-2.5 text-sm outline-none"
                >
                  {CURRENCIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid gap-2">
              <Label
                htmlFor={`${formId}-close-date`}
                className="text-muted-foreground"
              >
                {t('expectedCloseDate')}
              </Label>
              <Input
                id={`${formId}-close-date`}
                type="date"
                value={expectedCloseDate}
                onChange={(e) => setExpectedCloseDate(e.target.value)}
                className="border-border text-foreground"
              />
            </div>

            <div className="grid grid-cols-[1fr_150px] gap-3">
              <div className="grid gap-2">
                <Label
                  htmlFor={`${formId}-next-step`}
                  className="text-muted-foreground"
                >
                  {t('nextStep')}
                </Label>
                <Input
                  id={`${formId}-next-step`}
                  value={nextStep}
                  maxLength={NEXT_STEP_MAX}
                  onChange={(e) => setNextStep(e.target.value)}
                  placeholder={t('nextStepPlaceholder')}
                  className="border-border text-foreground"
                />
              </div>
              <div className="grid gap-2">
                <Label
                  htmlFor={`${formId}-next-step-due`}
                  className="text-muted-foreground"
                >
                  {t('nextStepDue')}
                </Label>
                <Input
                  id={`${formId}-next-step-due`}
                  type="date"
                  value={nextStepDue}
                  disabled={!nextStep.trim()}
                  onChange={(e) => setNextStepDue(e.target.value)}
                  className="border-border text-foreground"
                />
              </div>
            </div>

            <div className="grid gap-2">
              <Label
                htmlFor={`${formId}-forecast`}
                className="text-muted-foreground"
              >
                {t('forecast')}
              </Label>
              <select
                id={`${formId}-forecast`}
                value={forecastCategory}
                onChange={(e) => setForecastCategory(e.target.value)}
                className="border-input bg-card dark:bg-input/30 text-foreground focus:border-primary h-9 w-full rounded-lg border px-2.5 text-sm outline-none"
              >
                <option value="">{t('forecastNone')}</option>
                {FORECAST_CATEGORIES.map((f) => (
                  <option key={f} value={f}>
                    {t(`forecastCategories.${f}`)}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid gap-2">
              <Label
                htmlFor={`${formId}-stage`}
                className="text-muted-foreground"
              >
                {t('stage')}
              </Label>
              <select
                id={`${formId}-stage`}
                value={stageId}
                onChange={(e) => setStageId(e.target.value)}
                className="border-border bg-card dark:bg-muted text-foreground focus:border-primary h-9 w-full rounded-lg border px-2.5 text-sm outline-none"
              >
                {stages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {showStage(s.name)}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid gap-2">
              <Label
                htmlFor={`${formId}-assigned-to`}
                className="text-muted-foreground"
              >
                {t('assignedTo')}
              </Label>
              <select
                id={`${formId}-assigned-to`}
                value={assignedTo}
                onChange={(e) => setAssignedTo(e.target.value)}
                disabled={
                  !canWrite ||
                  (owners.length <= 1 && owners[0]?.id === assignedTo)
                }
                className="border-border bg-card dark:bg-muted text-foreground focus:border-primary h-9 w-full rounded-lg border px-2.5 text-sm outline-none disabled:opacity-70"
              >
                {/* Only a deal that already has no assignee (it belongs
                    to its creator) keeps the empty choice. */}
                {!assignedTo && <option value="">{t('unassigned')}</option>}
                {dealOwnerChoices(people, assignedTo).map(({ id, person }) => (
                  <option key={id} value={id}>
                    {person ? person.full_name || person.email : t('colleague')}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid gap-2">
              <Label
                htmlFor={`${formId}-notes`}
                className="text-muted-foreground"
              >
                {t('notes')}
              </Label>
              <Textarea
                id={`${formId}-notes`}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={t('notesPlaceholder')}
                className="border-border text-foreground min-h-[100px]"
              />
            </div>

            {deal && (
              <DealQualification
                key={`qualification:${deal.id}`}
                dealId={deal.id}
                frame={(title, body) => (
                  <div
                    role="group"
                    aria-labelledby={`${formId}-qualification-label`}
                    className="grid gap-2"
                  >
                    <Label
                      id={`${formId}-qualification-label`}
                      className="text-muted-foreground"
                    >
                      {title}
                    </Label>
                    {body}
                  </div>
                )}
              />
            )}

            {deal && (
              <DealPeople
                key={`people:${deal.id}`}
                dealId={deal.id}
                frame={(title, body) => (
                  <div
                    role="group"
                    aria-labelledby={`${formId}-people-label`}
                    className="grid gap-2"
                  >
                    <Label
                      id={`${formId}-people-label`}
                      className="text-muted-foreground"
                    >
                      {title}
                    </Label>
                    {body}
                  </div>
                )}
              />
            )}

            {deal && (
              <ActivityLog
                key={`activity:${deal.id}`}
                dealId={deal.id}
                frame={(title, action, body) => (
                  <div
                    role="group"
                    aria-labelledby={`${formId}-activity-label`}
                    className="grid gap-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <Label
                        id={`${formId}-activity-label`}
                        className="text-muted-foreground"
                      >
                        {title}
                      </Label>
                      {action}
                    </div>
                    {body}
                  </div>
                )}
              />
            )}

            {deal && (
              <DealRoomLinks
                contact={prefillFromDeal(deal)?.contact ?? null}
                deal={{ id: deal.id, title: deal.title }}
                frame={(roomsTitle, body) => (
                  <div
                    role="group"
                    aria-labelledby={`${formId}-rooms-label`}
                    className="grid gap-2"
                  >
                    <Label
                      id={`${formId}-rooms-label`}
                      className="text-muted-foreground"
                    >
                      {roomsTitle}
                    </Label>
                    {body}
                  </div>
                )}
              />
            )}

            {deal && (
              <div className="border-border bg-muted/50 space-y-2 rounded-lg border p-3">
                <p className="text-muted-foreground text-xs font-medium tracking-wider uppercase">
                  {t('status')}
                </p>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    onClick={() => handleStatusChange('won')}
                    disabled={
                      !canWrite || !!statusAction || deal.status === 'won'
                    }
                    className="bg-primary text-primary-foreground hover:bg-primary/90 flex-1 disabled:opacity-50"
                  >
                    {statusAction === 'won' ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <>
                        <Check className="me-1 h-4 w-4" />
                        {t('markAsWon')}
                      </>
                    )}
                  </Button>
                  <Button
                    type="button"
                    onClick={() => setLosing({ reason: '', note: '' })}
                    disabled={
                      !canWrite ||
                      !!statusAction ||
                      deal.status === 'lost' ||
                      losing !== null
                    }
                    className="flex-1 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    {statusAction === 'lost' ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <>
                        <X className="me-1 h-4 w-4" />
                        {t('markAsLost')}
                      </>
                    )}
                  </Button>
                </div>
                {losing && (
                  <div className="border-border bg-card-2 grid gap-2 rounded-md border p-3">
                    <Label
                      htmlFor={`${formId}-lost-reason`}
                      className="text-muted-foreground"
                    >
                      {t('lostReason')}
                    </Label>
                    <select
                      id={`${formId}-lost-reason`}
                      value={losing.reason}
                      onChange={(e) =>
                        setLosing({
                          ...losing,
                          reason: isLostReason(e.target.value)
                            ? e.target.value
                            : '',
                        })
                      }
                      className="border-input bg-card dark:bg-input/30 text-foreground focus:border-primary h-9 w-full rounded-lg border px-2.5 text-sm outline-none"
                    >
                      <option value="">{t('lostReasonNone')}</option>
                      {LOST_REASONS.map((r) => (
                        <option key={r} value={r}>
                          {t(`lostReasons.${r}`)}
                        </option>
                      ))}
                    </select>
                    <Label
                      htmlFor={`${formId}-lost-note`}
                      className="text-muted-foreground"
                    >
                      {t('lostNote')}
                    </Label>
                    <Textarea
                      id={`${formId}-lost-note`}
                      value={losing.note}
                      maxLength={LOST_NOTE_MAX}
                      onChange={(e) =>
                        setLosing({ ...losing, note: e.target.value })
                      }
                      placeholder={t('lostNotePlaceholder')}
                      className="border-border text-foreground min-h-[60px]"
                    />
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setLosing(null)}
                        disabled={!!statusAction}
                        className="flex-1"
                      >
                        {t('cancel')}
                      </Button>
                      <Button
                        type="button"
                        onClick={() => handleStatusChange('lost', losing)}
                        disabled={!canWrite || !!statusAction}
                        className="flex-1 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        {statusAction === 'lost' ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          t('confirmLost')
                        )}
                      </Button>
                    </div>
                  </div>
                )}
                {/* The reason is optional: a note alone still shows. */}
                {deal.status === 'lost' &&
                  (deal.lost_reason || deal.lost_note) && (
                    <p className="text-muted-foreground text-sm break-words">
                      {t('lostBecause', {
                        reason: [
                          isLostReason(deal.lost_reason)
                            ? t(`lostReasons.${deal.lost_reason}`)
                            : deal.lost_reason,
                          deal.lost_note,
                        ]
                          .filter(Boolean)
                          .join(' — '),
                      })}
                    </p>
                  )}
                {deal.status && deal.status !== 'open' && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => handleStatusChange('open')}
                    disabled={!canWrite || !!statusAction}
                    className="text-muted-foreground hover:text-foreground w-full"
                  >
                    {t('reopenDeal')}
                  </Button>
                )}
              </div>
            )}
          </div>

          <div className="border-border/50 bg-popover/80 border-t p-4">
            <div className="flex gap-2">
              <Button
                variant="outline"
                onClick={() => onOpenChange(false)}
                className="border-border text-muted-foreground hover:bg-muted flex-1 bg-transparent"
              >
                {t('cancel')}
              </Button>
              <Button
                onClick={handleSave}
                // Not while the loss panel is open: saving here would close
                // the sheet and drop the reason picked in it.
                disabled={
                  !canWrite ||
                  saving ||
                  losing !== null ||
                  !title.trim() ||
                  !contactId ||
                  !stageId
                }
                className="bg-primary text-primary-foreground hover:bg-primary/90 flex-1"
              >
                {saving
                  ? t('saving')
                  : deal
                    ? t('saveChanges')
                    : t('createDeal')}
              </Button>
            </div>

            {deal &&
              canWrite &&
              (confirmDelete ? (
                <div className="border-destructive/30 bg-destructive-soft mt-3 flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
                  <span className="text-destructive">{t('deletePrompt')}</span>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      disabled={deleting}
                      className="text-muted-foreground hover:bg-muted rounded px-2 py-1"
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={handleDelete}
                      disabled={deleting}
                      className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-700 disabled:opacity-50"
                    >
                      {deleting ? t('deleting') : t('confirm')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="text-destructive hover:text-destructive/80 mt-3 flex w-full items-center justify-center gap-1 text-xs"
                >
                  <Trash2 className="h-3 w-3" />
                  {t('deleteDeal')}
                </button>
              ))}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
