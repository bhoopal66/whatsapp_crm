'use client';

/**
 * Settings -> Staff alerts: reminders about cases the bank has approved
 * and that are not funded yet (migration 451), to the person responsible
 * and to the customer. Read and saved through staff_alert_unfunded_get and
 * _save (owners and admins); both are off until an admin turns them on,
 * and writing to customers asks first. Each text has its own dialog.
 */
import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { Pencil } from 'lucide-react';
import { toast } from 'sonner';

import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { TimePicker } from '@/components/ui/time-picker';
import { useAuth } from '@/hooks/use-auth';
import { ISO_WEEKDAYS } from '@/lib/staff-alerts/types';
import {
  UNFUNDED_LIMITS,
  unfundedDraft,
  unfundedSaveArgs,
  unfundedSettingsOk,
  type UnfundedCustomer,
  type UnfundedPage,
  type UnfundedSettings,
} from '@/lib/staff-alerts/unfunded';
import { isUnfundedTemplateUsable } from '@/lib/staff-alerts/unfunded-message';
import {
  dayLabel,
  daysSince,
  firstCustomerMessageDay,
  lastMessage,
} from '@/lib/staff-alerts/unfunded-view';
import { toggleDay } from '@/lib/staff-alerts/view';
import { createClient } from '@/lib/supabase/client';

import type { StaffAlertEditorTemplate } from './staff-alert-editor';
import {
  UnfundedTextDialog,
  type UnfundedWording,
} from './unfunded-text-dialog';

const NO_TEMPLATE = '__none__';
/** How many cases the list shows before "Show all". */
const FIRST = 10;

const readPage = async (): Promise<UnfundedPage | null> => {
  const { data, error } = await createClient().rpc('staff_alert_unfunded_get');
  return error ? null : (data as UnfundedPage);
};

export function UnfundedCard({
  templates,
  timezone,
}: {
  templates: readonly StaffAlertEditorTemplate[];
  timezone: string;
}) {
  const t = useTranslations('StaffAlerts.unfunded');
  const tCard = useTranslations('StaffAlerts.toSubmit');
  const tWhen = useTranslations('StaffAlertsEditor.when');
  const locale = useLocale();
  const { accountId } = useAuth();
  const [page, setPage] = useState<UnfundedPage | null>(null);
  /** What was changed and not saved yet: a reload keeps it. */
  const [edits, setEdits] = useState<Partial<UnfundedSettings>>({});
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Asked before customers are written to: how many, and from when. */
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState<{
    n: number;
    day: string | null;
  } | null>(null);
  const [wording, setWording] = useState<UnfundedWording | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [now] = useState(() => new Date());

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
          {tCard('retry')}
        </Button>
      </div>
    );
  if (!page) return null;

  const saved = unfundedDraft(page.settings);
  const draft = { ...saved, ...edits };
  const set = (change: Partial<UnfundedSettings>) =>
    setEdits((e) => ({ ...e, ...change }));
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);

  const save = async (change: Partial<UnfundedSettings>) => {
    setBusy(true);
    const { error } = await createClient().rpc(
      'staff_alert_unfunded_save',
      unfundedSaveArgs(change)
    );
    const fresh = error ? null : await readPage();
    setBusy(false);
    if (error) {
      toast.error(t('saveFailed'));
      return;
    }
    toast.success(tCard('saved'));
    // What was saved is no longer an edit; what was changed since is.
    setEdits(
      (e) =>
        Object.fromEntries(
          Object.entries(e).filter(
            ([key, value]) => value !== change[key as keyof UnfundedSettings]
          )
        ) as Partial<UnfundedSettings>
    );
    setFailed(!fresh);
    if (fresh) setPage(fresh);
  };

  /** Read again: another admin may have changed something since. */
  const refresh = async () => {
    setBusy(true);
    const fresh = await readPage();
    setBusy(false);
    if (fresh) setPage(fresh);
    else toast.error(t('loadFailed'));
    return fresh;
  };

  const toggleCustomer = async (on: boolean) => {
    if (!on) return save({ customer_on: false });
    const fresh = await refresh();
    if (!fresh) return;
    setQuestion({
      n: fresh.customers.filter((c) => !c.blocked).length,
      day: firstCustomerMessageDay(
        unfundedDraft(fresh.settings),
        fresh.customers,
        new Date(),
        timezone
      ),
    });
    setAsking(true);
  };

  const openWording = async (which: UnfundedWording) => {
    if (await refresh()) setWording(which);
  };

  const ownText = (which: UnfundedWording) =>
    (which === 'staff'
      ? page.settings?.staff_text
      : page.settings?.customer_text) ?? null;

  const editMessage = (which: UnfundedWording) => (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void openWording(which)}
      >
        <Pencil />
        {tCard('wording.edit')}
      </Button>
      {ownText(which) ? (
        <span className="text-muted-foreground text-xs">
          {tCard('wording.own')}
        </span>
      ) : null}
    </div>
  );

  const number = (key: keyof typeof UNFUNDED_LIMITS, label: string) => (
    <Input
      type="number"
      min={UNFUNDED_LIMITS[key].min}
      max={UNFUNDED_LIMITS[key].max}
      value={Number.isNaN(draft[key]) ? '' : draft[key]}
      onChange={(e) =>
        set({
          [key]: e.target.value === '' ? Number.NaN : Number(e.target.value),
        })
      }
      aria-label={label}
      className="h-8 w-20"
    />
  );

  const templateKey = (name: string, language: string | null) =>
    `${name}|${language ?? ''}`;
  const usable = templates.filter(isUnfundedTemplateUsable);
  const template = draft.template_name
    ? templateKey(draft.template_name, draft.template_language)
    : NO_TEMPLATE;
  const templateItems: Record<string, string> = {
    [NO_TEMPLATE]: t('template.none'),
    ...Object.fromEntries(
      usable.map((x) => [
        templateKey(x.name, x.language ?? null),
        `${x.name} (${x.language})`,
      ])
    ),
  };
  const templateGone = !(template in templateItems);

  const customers = showAll ? page.customers : page.customers.slice(0, FIRST);

  return (
    <section className="bg-card space-y-4 rounded-lg border p-4">
      <div className="space-y-1">
        <h3 className="text-foreground text-sm font-medium">{t('title')}</h3>
        <p className="text-muted-foreground text-sm">{t('description')}</p>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t('sendAt')}</span>
          <TimePicker
            value={draft.send_time}
            fallback="10:00"
            onChange={(v) => set({ send_time: v })}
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
                onClick={() => set({ days: toggleDay(draft.days, d) })}
              >
                {tWhen(`dayNames.${d}`)}
              </Button>
            );
          })}
        </div>
        <p className="text-muted-foreground text-xs">{tCard('startsNext')}</p>
      </div>

      <div className="border-border space-y-2 border-t pt-4">
        <SectionHead
          title={t('staff.title')}
          description={t('staff.description')}
          state={t(saved.staff_on ? 'on' : 'off')}
        >
          <Switch
            checked={saved.staff_on}
            disabled={busy}
            onCheckedChange={(v) => void save({ staff_on: !!v })}
            aria-label={t('staff.title')}
            className="mt-0.5"
          />
        </SectionHead>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t('every')}</span>
          {number('staff_every_days', t('staff.everyLabel'))}
          <span>{t('days')}</span>
        </div>
        {editMessage('staff')}
        {page.people.length ? (
          <ul className="flex flex-wrap gap-1.5">
            {page.people.map((p) => (
              <li key={p.user_id}>
                <Badge className="bg-muted text-foreground">
                  {p.has_number
                    ? tCard('person', { name: p.full_name ?? '', n: p.cases })
                    : t('staff.personBellOnly', {
                        name: p.full_name ?? '',
                        n: p.cases,
                      })}
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
        {page.unseen ? (
          <p className="text-warning text-xs">
            {t('staff.unseen', { n: page.unseen })}
          </p>
        ) : null}
      </div>

      <div className="border-border space-y-2 border-t pt-4">
        <SectionHead
          title={t('customer.title')}
          description={t('customer.description')}
          state={t(saved.customer_on ? 'on' : 'off')}
        >
          <Switch
            checked={saved.customer_on}
            disabled={busy}
            onCheckedChange={(v) => void toggleCustomer(!!v)}
            aria-label={t('customer.title')}
            className="mt-0.5"
          />
        </SectionHead>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t('every')}</span>
          {number('customer_every_days', t('customer.everyLabel'))}
          <span>{t('days')}</span>
          <span>{t('customer.atMost')}</span>
          {number('customer_max', t('customer.maxLabel'))}
          <span>{t('customer.messages')}</span>
        </div>
        {editMessage('customer')}
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>{t('template.label')}</span>
            <Select
              items={
                templateGone
                  ? { ...templateItems, [template]: draft.template_name ?? '' }
                  : templateItems
              }
              value={template}
              onValueChange={(v) => {
                const x = usable.find(
                  (u) => templateKey(u.name, u.language ?? null) === v
                );
                set({
                  template_name: x?.name ?? null,
                  template_language: x?.language ?? null,
                });
              }}
            >
              <SelectTrigger
                aria-label={t('template.label')}
                className="w-64 max-w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(templateItems).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {templateGone ? (
            <p className="text-warning text-xs">{t('template.gone')}</p>
          ) : null}
          <p className="text-muted-foreground text-xs">{t('template.why')}</p>
        </div>
      </div>

      <Button
        size="sm"
        disabled={busy || !changed || !unfundedSettingsOk(draft)}
        onClick={() => void save(edits)}
      >
        {tCard('save')}
      </Button>

      <div className="border-border space-y-2 border-t pt-4">
        {page.customers.length ? (
          <>
            <p className="text-sm font-medium">{t('list.title')}</p>
            <ul className="divide-border divide-y">
              {customers.map((c) => (
                <li key={c.case_id} className="space-y-0.5 py-2 text-sm">
                  <p className="flex flex-wrap gap-x-2">
                    <Link
                      href={`/cases/${c.case_id}`}
                      className="font-medium hover:underline"
                    >
                      {c.company}
                    </Link>
                    <span className="text-muted-foreground">
                      {[
                        c.bank,
                        t('list.approved', {
                          n: daysSince(c.since, now, timezone),
                        }),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </p>
                  <p className="text-muted-foreground text-xs">
                    <CustomerLine
                      customer={c}
                      locale={locale}
                      timezone={timezone}
                    />
                  </p>
                </li>
              ))}
            </ul>
            {page.customers.length > customers.length ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setShowAll(true)}
              >
                {t('list.showAll', { n: page.customers.length })}
              </Button>
            ) : null}
          </>
        ) : (
          <p className="text-muted-foreground text-sm">{t('list.none')}</p>
        )}
      </div>

      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('confirm.title')}
        description={
          question?.day
            ? t('confirm.body', {
                n: question.n,
                day: dayLabel(question.day, locale),
                time: saved.send_time,
              })
            : t('confirm.nobody')
        }
        cancelLabel={tCard('cancel')}
        confirmLabel={t('confirm.turnOn')}
        onConfirm={() => {
          setAsking(false);
          void save({ customer_on: true });
        }}
      />
      {wording ? (
        <UnfundedTextDialog
          which={wording}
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

/** A switch with its name, whether it is on, and what it does. */
function SectionHead({
  title,
  description,
  state,
  children,
}: {
  title: string;
  description: string;
  state: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      {children}
      <div className="min-w-0 flex-1 space-y-1">
        <h4 className="text-foreground text-sm font-medium">
          {title}{' '}
          <span className="text-muted-foreground font-normal">· {state}</span>
        </h4>
        <p className="text-muted-foreground text-sm">{description}</p>
      </div>
    </div>
  );
}

/** Where a message goes or why none does, and what went out so far. */
function CustomerLine({
  customer: c,
  locale,
  timezone,
}: {
  customer: UnfundedCustomer;
  locale: string;
  timezone: string;
}) {
  const t = useTranslations('StaffAlerts.unfunded');
  const last = lastMessage(c, timezone);
  return [
    c.blocked ? t(`blocked.${c.blocked}`) : c.route && t(`route.${c.route}`),
    (c.sent > 0 || !c.blocked) && t('list.sent', { n: c.sent }),
    last &&
      t('list.last', {
        day: dayLabel(last.date, locale),
        result: t(`status.${last.status}`),
      }),
  ]
    .filter(Boolean)
    .join(' · ');
}
