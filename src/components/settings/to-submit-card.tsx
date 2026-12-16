'use client';

/**
 * Settings -> Staff alerts: what happens to cases that stay in To submit
 * (migration 438). Read and saved through staff_alert_to_submit_get and
 * _save (owners and admins); Send now goes out from the server. Each
 * message's wording has its own dialog (442).
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, Pencil, Send } from 'lucide-react';
import { toast } from 'sonner';

import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { TimePicker } from '@/components/ui/time-picker';
import { useAuth } from '@/hooks/use-auth';
import { sendToSubmitNow } from '@/lib/staff-alerts/client';
import {
  TO_SUBMIT_MAX,
  toSubmitDraft,
  toSubmitSaveArgs,
  toSubmitSettingsOk,
  type ToSubmitPage,
  type ToSubmitSettings,
  type ToSubmitStep,
} from '@/lib/staff-alerts/to-submit';
import {
  ISO_WEEKDAYS,
  type AutomationNumberInfo,
} from '@/lib/staff-alerts/types';
import {
  automationNumberName,
  toggleDay,
  toSubmitDescriptionKey,
} from '@/lib/staff-alerts/view';
import { createClient } from '@/lib/supabase/client';

import type { StaffAlertEditorMember } from './staff-alert-editor';
import { StaffAlertMultiSelect } from './staff-alert-multi-select';
import { ToSubmitTextDialog } from './to-submit-text-dialog';

const readPage = async (): Promise<ToSubmitPage | null> => {
  const { data, error } = await createClient().rpc('staff_alert_to_submit_get');
  return error ? null : (data as ToSubmitPage);
};

export function ToSubmitCard({
  members,
  automation = null,
  onSent,
}: {
  members: readonly StaffAlertEditorMember[];
  /** The number for automatic messages; null without one. */
  automation?: AutomationNumberInfo | null;
  /** After Send now: the log below has new rows. */
  onSent: () => void;
}) {
  const t = useTranslations('StaffAlerts.toSubmit');
  const tWhen = useTranslations('StaffAlertsEditor.when');
  const { accountId } = useAuth();
  const [page, setPage] = useState<ToSubmitPage | null>(null);
  /** What was changed and not saved yet: a reload keeps it. */
  const [edits, setEdits] = useState<Partial<ToSubmitSettings>>({});
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  /** The step whose message is being edited. */
  const [wording, setWording] = useState<ToSubmitStep | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    void readPage().then((next) => {
      if (cancelled) return;
      setFailed(!next);
      if (next) setPage(next);
    });
    return () => {
      cancelled = true;
    };
  }, [accountId, attempt]);

  if (failed)
    return (
      <div className="bg-card flex flex-wrap items-center gap-3 rounded-lg border p-4 text-sm">
        <p className="text-destructive">{t('loadFailed')}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setAttempt((n) => n + 1)}
        >
          {t('retry')}
        </Button>
      </div>
    );
  if (!page) return null;

  const saved = toSubmitDraft(page.settings);
  const draft = { ...saved, ...edits };
  const set = <K extends keyof ToSubmitSettings>(
    key: K,
    value: ToSubmitSettings[K]
  ) => setEdits((e) => ({ ...e, [key]: value }));
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  const ok = toSubmitSettingsOk(draft);
  // Figures of the saved limits: not beside numbers being edited.
  const over = changed ? null : page.over;
  const reached = new Set(
    page.people.filter((p) => p.has_number).map((p) => p.user_id)
  ).size;

  const save = async (next: ToSubmitSettings) => {
    setBusy(true);
    const { error } = await createClient().rpc(
      'staff_alert_to_submit_save',
      toSubmitSaveArgs(next)
    );
    const fresh = error ? null : await readPage();
    setBusy(false);
    if (error) {
      toast.error(t('saveFailed'));
      return;
    }
    toast.success(t('saved'));
    // What was saved is no longer an edit; what was changed since is.
    setEdits(
      (e) =>
        Object.fromEntries(
          Object.entries(e).filter(
            ([key, value]) => value !== next[key as keyof ToSubmitSettings]
          )
        ) as Partial<ToSubmitSettings>
    );
    setFailed(!fresh);
    if (fresh) setPage(fresh);
  };

  const sendNow = async () => {
    setAsking(false);
    setBusy(true);
    const res = await sendToSubmitNow();
    setBusy(false);
    if (!res.ok) toast.error(t('sendFailed'));
    else if (res.data.running) toast.info(t('running'));
    else {
      if (res.data.sent) toast.success(t('sent', { n: res.data.sent }));
      if (res.data.failed) toast.error(t('notSent', { n: res.data.failed }));
      if (!res.data.sent && !res.data.failed) toast.info(t('nothing'));
    }
    onSent();
  };

  /** Read again first: another admin may have changed the words since. */
  const openWording = async (step: ToSubmitStep) => {
    setBusy(true);
    const fresh = await readPage();
    setBusy(false);
    if (!fresh) {
      toast.error(t('loadFailed'));
      return;
    }
    setPage(fresh);
    setWording(step);
  };

  const ownText = (step: ToSubmitStep) =>
    (step === 'to_submit_people'
      ? page.settings?.people_text
      : page.settings?.coordinator_text) ?? null;

  const editMessage = (step: ToSubmitStep) => (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void openWording(step)}
      >
        <Pencil />
        {t('wording.edit')}
      </Button>
      {ownText(step) ? (
        <span className="text-muted-foreground text-xs">
          {t('wording.own')}
        </span>
      ) : null}
    </div>
  );

  const who = (step: ToSubmitStep) => {
    const people = changed
      ? []
      : page.people.filter((p) => p.automation === step);
    if (!people.length) return null;
    return (
      <ul className="flex flex-wrap gap-1.5">
        {people.map((p) => (
          <li key={p.user_id}>
            <Badge
              className={
                p.has_number
                  ? 'bg-muted text-foreground'
                  : 'bg-warning-soft text-warning'
              }
            >
              {t(p.has_number ? 'person' : 'personNoNumber', {
                name: p.full_name ?? '',
                n: p.cases,
              })}
            </Badge>
          </li>
        ))}
      </ul>
    );
  };

  return (
    <section className="bg-card space-y-4 rounded-lg border p-4">
      <div className="flex items-start gap-3">
        <Switch
          checked={saved.enabled}
          disabled={busy}
          onCheckedChange={(v) => void save({ ...saved, enabled: !!v })}
          aria-label={t('enable')}
          className="mt-0.5"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-foreground text-sm font-medium">{t('title')}</h3>
          <p className="text-muted-foreground text-sm">
            {t(toSubmitDescriptionKey(automation), {
              number: automationNumberName(automation) ?? '',
            })}
          </p>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t('sendAt')}</span>
          <TimePicker
            value={draft.send_time}
            fallback="10:00"
            onChange={(v) => set('send_time', v)}
            hourLabel={tWhen('hourFor', { field: t('sendAt') })}
            minuteLabel={tWhen('minuteFor', { field: t('sendAt') })}
          />
        </div>
        <div
          role="group"
          aria-label={tWhen('days')}
          className="flex flex-wrap gap-1.5"
        >
          {ISO_WEEKDAYS.map((d) => {
            const on = draft.days.includes(d);
            return (
              <Button
                key={d}
                type="button"
                size="sm"
                variant={on ? 'default' : 'outline'}
                aria-pressed={on}
                onClick={() => set('days', toggleDay(draft.days, d))}
              >
                {tWhen(`dayNames.${d}`)}
              </Button>
            );
          })}
        </div>
        <p className="text-muted-foreground text-xs">{t('startsNext')}</p>
      </div>

      <Step
        label={t('hours')}
        max={TO_SUBMIT_MAX.hours}
        value={draft.coordinator_hours}
        onChange={(v) => set('coordinator_hours', v)}
        over={over?.coordinators ?? null}
        title={t('coordinators')}
      >
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          <Check
            checked={draft.coordinator_message}
            onChange={(v) => set('coordinator_message', v)}
            label={t('message')}
          />
          <Check
            checked={draft.coordinator_banner}
            onChange={(v) => set('coordinator_banner', v)}
            label={t('banner')}
          />
        </div>
        {editMessage('to_submit_coordinators')}
        {who('to_submit_coordinators')}
      </Step>

      <Step
        label={t('days')}
        max={TO_SUBMIT_MAX.days}
        value={draft.people_days}
        onChange={(v) => set('people_days', v)}
        over={over?.people ?? null}
        title={t('people')}
      >
        <StaffAlertMultiSelect
          label={t('peopleMessage')}
          emptyText={t('nobody')}
          options={members.map((m) => ({ id: m.user_id, label: m.full_name }))}
          value={draft.people_ids}
          onChange={(v) => set('people_ids', v)}
        />
        {editMessage('to_submit_people')}
        {who('to_submit_people')}
      </Step>

      <Step
        label={t('days')}
        max={TO_SUBMIT_MAX.days}
        value={draft.admin_days}
        onChange={(v) => set('admin_days', v)}
        over={over?.admins ?? null}
        title={t('admins')}
      >
        <Check
          checked={draft.admin_banner}
          onChange={(v) => set('admin_banner', v)}
          label={t('banner')}
        />
      </Step>

      {!changed && page.people.some((p) => !p.has_number) ? (
        <p className="text-muted-foreground text-xs">{t('numberHint')}</p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy || !changed || !ok}
          onClick={() => void save(draft)}
        >
          {t('save')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || changed || !saved.enabled || reached === 0}
          onClick={() => setAsking(true)}
        >
          {busy ? <Loader2 className="animate-spin" /> : <Send />}
          {t('sendNow')}
        </Button>
      </div>

      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('sendNowTitle')}
        description={t('sendNowBody', { n: reached })}
        cancelLabel={t('cancel')}
        confirmLabel={t('sendNow')}
        onConfirm={() => void sendNow()}
      />
      {wording ? (
        <ToSubmitTextDialog
          step={wording}
          over={
            wording === 'to_submit_people'
              ? saved.people_days
              : saved.coordinator_hours
          }
          saved={ownText(wording)}
          onClose={() => setWording(null)}
          onSaved={() => {
            setWording(null);
            setAttempt((n) => n + 1);
          }}
        />
      ) : null}
    </section>
  );
}

/** "After [24] hours: the bank's coordinators", and what then happens. */
function Step({
  title,
  label,
  max,
  value,
  onChange,
  over,
  children,
}: {
  title: string;
  label: string;
  max: number;
  value: number;
  onChange: (value: number) => void;
  /** Cases over the saved limit now; null while it is being edited. */
  over: number | null;
  children: ReactNode;
}) {
  const t = useTranslations('StaffAlerts.toSubmit');
  return (
    <div className="border-border space-y-2 border-t pt-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>{t('after')}</span>
        <Input
          type="number"
          min={1}
          max={max}
          value={Number.isNaN(value) ? '' : value}
          onChange={(e) =>
            onChange(
              e.target.value === '' ? Number.NaN : Number(e.target.value)
            )
          }
          aria-label={`${t('after')} (${label}): ${title}`}
          className="h-8 w-20"
        />
        <span>{label}</span>
        <span className="text-foreground font-medium">{title}</span>
        {over !== null ? (
          <span className="text-muted-foreground text-xs">
            {t('over', { n: over })}
          </span>
        ) : null}
      </div>
      {children}
    </div>
  );
}

function Check({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm">
      <Checkbox
        checked={checked}
        onCheckedChange={(v) => onChange(v === true)}
      />
      {label}
    </label>
  );
}
