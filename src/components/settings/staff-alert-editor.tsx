'use client';

/**
 * The Staff alerts rule editor (migration 415): one rule's what, when,
 * who and message, saved through /api/staff-alerts. The decidable logic
 * (validation, the kind-switch default, template mapping) lives in
 * lib/staff-alerts/editor.ts; the exported types and props are the
 * contract with staff-alerts-panel.tsx.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { TimePicker } from '@/components/ui/time-picker';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { DEPARTMENTS, type Department } from '@/lib/auth/departments';
import {
  createStaffAlert,
  testStaffAlert,
  updateStaffAlert,
} from '@/lib/staff-alerts/client';
import {
  chooseTemplate,
  draftForSave,
  hasErrors,
  seedMessage,
  serverFieldError,
  setTemplateParam,
  switchKind,
  templateVariableKeys,
  toggleId,
  validateDraft,
  type EditorErrorKey,
  type EditorField,
} from '@/lib/staff-alerts/editor';
import {
  isStaffAlertTemplateUsable,
  staffAlertTemplateProblem,
  type StaffAlertTemplateFields,
} from '@/lib/staff-alerts/template-check';
import {
  ISO_WEEKDAYS,
  STAFF_ALERT_KINDS,
  STAFF_ALERT_LIMITS,
  STAFF_ALERT_PLACEHOLDERS,
  STAFF_ALERT_ROLES,
  type StaffAlertKind,
  type StaffAlertPlaceholder,
  type StaffAlertRule,
  type StaffAlertRuleInput,
} from '@/lib/staff-alerts/types';
import {
  audienceCount,
  companyNumberOptions,
  errorMessageKey,
  insertPlaceholder,
  renderPreview,
  sampleVars,
  toggleDay,
  type AudienceMember,
  type ChannelLike,
  type CompanyNumberOption,
} from '@/lib/staff-alerts/view';
import { cn } from '@/lib/utils';

import { StaffAlertMultiSelect } from './staff-alert-multi-select';
import { StaffAlertPreviewDialog } from './staff-alert-preview-dialog';

/** An active member (deactivated ones are left out by the panel). */
export interface StaffAlertEditorMember extends AudienceMember {
  full_name: string;
}

export interface StaffAlertEditorTeam {
  id: string;
  name: string;
  member_ids: string[];
}

/**
 * A message_templates row; the editor offers the ones a staff alert can
 * send (template-check.ts). The header and buttons are optional: the
 * check treats a missing one as absent.
 */
export interface StaffAlertEditorTemplate extends Pick<
  StaffAlertTemplateFields,
  'header_type' | 'header_content' | 'header_media_url' | 'buttons'
> {
  id: string;
  name: string;
  language: string | null;
  category: string;
  status: string;
  body_text: string;
}

export interface StaffAlertEditorContext {
  members: StaffAlertEditorMember[];
  teams: StaffAlertEditorTeam[];
  /** As /api/whatsapp/channels returns them; the editor offers company numbers only. */
  channels: ChannelLike[];
  /** The linked number for automatic messages; null without one. */
  automationNumber: string | null;
  templates: StaffAlertEditorTemplate[];
  /** The workspace clock (IANA), from GET /api/staff-alerts. */
  timezone: string;
  /** The signed-in admin: the preview's sample name, and whether a test can go to them. */
  me: { user_id: string; full_name: string; has_number: boolean };
}

export interface StaffAlertEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null: a new rule (POST); else the rule being edited (PUT). */
  ruleId: string | null;
  /** newDraft(...), ruleToInput(rule) or duplicateInput(...). */
  initial: StaffAlertRuleInput;
  context: StaffAlertEditorContext;
  /** After a successful save; the panel refreshes its list. */
  onSaved: (rule: StaffAlertRule) => void;
}

/**
 * Each kind's default message, read raw: the text carries `{first_name}`
 * style placeholders that ICU would otherwise treat as arguments.
 */
export function useStaffAlertDefaultMessage(): (
  kind: StaffAlertKind
) => string {
  const t = useTranslations('StaffAlertsEditor');
  return useCallback(
    (kind: StaffAlertKind) => String(t.raw(`defaultMessages.${kind}`)),
    [t]
  );
}

export function StaffAlertEditor(props: StaffAlertEditorProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {/* Mounted per opening, so the draft is seeded from `initial` each time. */}
      {props.open && <EditorBody {...props} />}
    </Dialog>
  );
}

/** Fields whose error shows as soon as it holds, not only after Save. */
const LIVE_FIELDS: readonly EditorField[] = ['counts', 'window'];

type TestResult =
  | { ok: true; text: string; from?: string }
  | { ok: false; key: string; detail: string | null };

function EditorBody({
  onOpenChange,
  ruleId,
  initial,
  context,
  onSaved,
}: StaffAlertEditorProps) {
  const t = useTranslations('StaffAlertsEditor');
  const tSa = useTranslations('StaffAlerts');
  const tRoles = useTranslations('Settings.roles');
  const tDept = useTranslations('Settings.departments.names');
  const defaultMessage = useStaffAlertDefaultMessage();

  const numbers = useMemo(
    () => companyNumberOptions(context.channels),
    [context.channels]
  );
  const teamMembers = useMemo(
    () => new Map(context.teams.map((team) => [team.id, team.member_ids])),
    [context.teams]
  );
  const teamOptions = useMemo(
    () => context.teams.map((team) => ({ id: team.id, label: team.name })),
    [context.teams]
  );
  const memberOptions = useMemo(
    () =>
      context.members
        .map((m) => ({ id: m.user_id, label: m.full_name }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [context.members]
  );
  const departmentOptions = useMemo(
    () => DEPARTMENTS.map((d) => ({ id: d, label: tDept(d) })),
    [tDept]
  );

  const [draft, setDraft] = useState<StaffAlertRuleInput>(() =>
    seedMessage(initial, numbers, defaultMessage)
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formDetail, setFormDetail] = useState<string | null>(null);
  // A 400's field, kept only while the draft it answered is unchanged.
  const [serverError, setServerError] = useState<{
    draft: StaffAlertRuleInput;
    field: EditorField;
    key: EditorErrorKey;
  } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const messageRef = useRef<HTMLTextAreaElement>(null);

  const set = <K extends keyof StaffAlertRuleInput>(
    key: K,
    value: StaffAlertRuleInput[K]
  ) => setDraft((d) => ({ ...d, [key]: value }));

  // What the list offers: the templates a staff alert can send, plus the
  // rule's own template if it no longer qualifies (kept, with a warning).
  const templates = context.templates.filter(
    (x) => isStaffAlertTemplateUsable(x) || x.id === draft.template_id
  );
  const errors = validateDraft(draft, numbers, templates);
  const serverKey =
    serverError && serverError.draft === draft ? serverError : null;
  const errorFor = (field: EditorField) =>
    serverKey?.field === field
      ? serverKey.key
      : attempted || LIVE_FIELDS.includes(field)
        ? errors[field]
        : undefined;
  const fieldError = (field: EditorField) => {
    const key = errorFor(field);
    return key ? (
      <p className="text-destructive text-xs" role="alert">
        {t(`errors.${key}`)}
      </p>
    ) : null;
  };
  const numberLabel = (n: CompanyNumberOption) =>
    [
      n.label,
      t(`send.providers.${n.provider}`),
      ...(n.connected ? [] : [t('send.notConnected')]),
    ].join(' · ');

  const number = numbers.find((n) => n.id === draft.channel_id);
  const template = templates.find((x) => x.id === draft.template_id);
  const variableKeys = templateVariableKeys(template?.body_text).slice(
    0,
    STAFF_ALERT_LIMITS.templateParamsMax
  );
  const variableCount = variableKeys.length;
  const templateProblem = template ? staffAlertTemplateProblem(template) : null;
  const audience = audienceCount(draft, context.members, teamMembers);
  const preview = renderPreview(
    draft.message_text,
    sampleVars({
      fullName: context.me.full_name,
      rule: draft,
      today: new Date(),
    })
  );

  function insertToken(key: StaffAlertPlaceholder) {
    const el = messageRef.current;
    const start = el?.selectionStart ?? draft.message_text.length;
    const end = el?.selectionEnd ?? start;
    const next = insertPlaceholder(draft.message_text, key, start, end);
    set('message_text', next.text);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.caret, next.caret);
    });
  }

  /** Marks every field; true when the draft may go to the API. */
  function checkAll(): boolean {
    setAttempted(true);
    setFormDetail(null);
    if (hasErrors(errors)) {
      setFormError(t('footer.fixErrors'));
      return false;
    }
    setFormError(null);
    return true;
  }

  async function save() {
    if (!checkAll()) return;
    setSaving(true);
    const input = draftForSave(draft, numbers);
    const res = ruleId
      ? await updateStaffAlert(ruleId, input)
      : await createStaffAlert(input);
    setSaving(false);
    if (res.ok) {
      onSaved(res.data.rule);
      onOpenChange(false);
      return;
    }
    if (res.status === 409)
      setFormError(
        t('footer.tooManyRules', { max: STAFF_ALERT_LIMITS.rulesPerWorkspace })
      );
    else if (res.status === 0) setFormError(tSa('errors.network'));
    else {
      // A 400 names the field and words it in English: show the editor's
      // own message for that field, the API's text only as a muted detail.
      const known = serverFieldError(res.field);
      if (known) setServerError({ draft, ...known });
      setFormError(known ? t(`errors.${known.key}`) : t('footer.saveFailed'));
      setFormDetail(res.error || null);
    }
  }

  async function sendTest() {
    if (!checkAll()) return;
    setTesting(true);
    setTestResult(null);
    const res = await testStaffAlert(draftForSave(draft, numbers), ruleId);
    setTesting(false);
    setTestResult(
      res.ok
        ? { ok: true, text: res.data.text, from: res.data.sent_from }
        : { ok: false, ...errorMessageKey(res.error) }
    );
  }

  return (
    <DialogContent className="flex flex-col overflow-hidden sm:max-w-2xl">
      <DialogHeader className="shrink-0">
        <DialogTitle>{ruleId ? t('title.edit') : t('title.new')}</DialogTitle>
        <DialogDescription>{t('description')}</DialogDescription>
      </DialogHeader>

      <div className="-mx-1 min-h-0 flex-1 space-y-6 overflow-y-auto px-1">
        <div className="space-y-1.5">
          <Label htmlFor="staff-alert-name">{t('name.label')}</Label>
          <Input
            id="staff-alert-name"
            value={draft.name}
            maxLength={STAFF_ALERT_LIMITS.nameMax}
            placeholder={t('name.placeholder')}
            aria-invalid={!!errorFor('name')}
            onChange={(e) => set('name', e.target.value)}
          />
          {fieldError('name')}
        </div>

        <Section title={t('what.heading')}>
          <RadioGroup
            aria-label={t('what.heading')}
            value={draft.kind}
            onValueChange={(k) =>
              setDraft((d) =>
                switchKind(d, k as StaffAlertKind, defaultMessage)
              )
            }
            className="grid gap-2 sm:grid-cols-3"
          >
            {STAFF_ALERT_KINDS.map((k) => (
              <label
                key={k}
                className={cn(
                  'border-border bg-card-2 flex cursor-pointer items-start gap-2.5 rounded-lg border p-3',
                  draft.kind === k && 'border-primary'
                )}
              >
                <RadioGroupItem value={k} className="mt-0.5" />
                <span className="space-y-0.5">
                  <span className="block text-sm font-medium">
                    {t(`what.kinds.${k}`)}
                  </span>
                  <span className="text-muted-foreground block text-xs">
                    {t(`what.kinds.${k}Hint`)}
                  </span>
                </span>
              </label>
            ))}
          </RadioGroup>

          {draft.kind === 'crm' ? (
            <p className="text-sm">{t('what.crmRule')}</p>
          ) : (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span>
                  {draft.kind === 'calls'
                    ? t('what.callsMinBefore')
                    : t('what.messagesMinBefore')}
                </span>
                <Input
                  type="number"
                  dir="ltr"
                  min={1}
                  max={STAFF_ALERT_LIMITS.minCountMax}
                  className="w-20"
                  aria-label={t('what.minimum')}
                  aria-invalid={!!errorFor('minCount')}
                  value={
                    Number.isNaN(draft.min_count) ? '' : String(draft.min_count)
                  }
                  onChange={(e) =>
                    set(
                      'min_count',
                      e.target.value === ''
                        ? Number.NaN
                        : Number(e.target.value)
                    )
                  }
                />
                <span>
                  {draft.kind === 'calls'
                    ? t('what.callsMinAfter')
                    : t('what.messagesMinAfter')}
                </span>
              </div>
              {fieldError('minCount')}
            </div>
          )}

          {draft.kind === 'calls' && (
            <div className="space-y-2">
              <div className="grid gap-2 sm:grid-cols-2">
                <CheckRow
                  checked={draft.count_outgoing}
                  onChange={(v) => set('count_outgoing', v)}
                  label={t('what.countOutgoing')}
                />
                <CheckRow
                  checked={draft.count_internal}
                  onChange={(v) => set('count_internal', v)}
                  label={t('what.countInternal')}
                />
                <CheckRow
                  checked={draft.count_incoming}
                  onChange={(v) => set('count_incoming', v)}
                  label={t('what.countIncoming')}
                />
                <CheckRow
                  checked={draft.count_unanswered}
                  onChange={(v) => set('count_unanswered', v)}
                  label={t('what.countUnanswered')}
                />
              </div>
              {fieldError('counts')}
            </div>
          )}

          {draft.kind === 'messages' && (
            <CheckRow
              checked={draft.company_numbers_only}
              onChange={(v) => set('company_numbers_only', v)}
              label={t('what.companyNumbersOnly')}
            />
          )}

          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>{t('what.countFrom')}</span>
              <TimePicker
                value={draft.count_from}
                fallback="00:00"
                onChange={(v) => set('count_from', v)}
                hourLabel={t('when.hourFor', { field: t('what.countFrom') })}
                minuteLabel={t('when.minuteFor', {
                  field: t('what.countFrom'),
                })}
              />
              <span>{t('what.countUntil')}</span>
            </div>
            {fieldError('window')}
          </div>
        </Section>

        <Section title={t('when.heading')}>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>{t('when.checkAt')}</span>
            <TimePicker
              value={draft.check_time}
              fallback="10:30"
              onChange={(v) => set('check_time', v)}
              hourLabel={t('when.hourFor', { field: t('when.checkAt') })}
              minuteLabel={t('when.minuteFor', { field: t('when.checkAt') })}
            />
          </div>
          <div className="space-y-1">
            <div
              role="group"
              aria-label={t('when.days')}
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
                    {t(`when.dayNames.${d}`)}
                  </Button>
                );
              })}
            </div>
            {fieldError('days')}
          </div>
          <p className="text-muted-foreground text-xs">
            {t('when.timezone', { zone: context.timezone })}{' '}
            {t('when.startsNext')}
          </p>
        </Section>

        <Section title={t('who.heading')}>
          <div className="space-y-1.5">
            <p className="text-sm font-medium">{t('who.roles')}</p>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {[...STAFF_ALERT_ROLES].reverse().map((role) => (
                <CheckRow
                  key={role}
                  checked={draft.roles.includes(role)}
                  onChange={() => set('roles', toggleId(draft.roles, role))}
                  label={tRoles(role)}
                />
              ))}
            </div>
            {fieldError('roles')}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <StaffAlertMultiSelect
              label={t('who.teams')}
              emptyText={t('who.teamsAny')}
              options={teamOptions}
              value={draft.team_ids}
              onChange={(v) => set('team_ids', v)}
            />
            <StaffAlertMultiSelect
              label={t('who.departments')}
              emptyText={t('who.departmentsAny')}
              options={departmentOptions}
              value={draft.departments}
              onChange={(v) => set('departments', v as Department[])}
            />
            <StaffAlertMultiSelect
              label={t('who.people')}
              emptyText={t('who.peopleAll')}
              options={memberOptions}
              value={draft.user_ids}
              onChange={(v) => set('user_ids', v)}
            />
            <StaffAlertMultiSelect
              label={t('who.exclude')}
              emptyText={t('who.excludeNone')}
              options={memberOptions}
              value={draft.exclude_user_ids}
              onChange={(v) => set('exclude_user_ids', v)}
            />
          </div>
          {draft.kind === 'calls' && (
            <CheckRow
              checked={draft.require_extension}
              onChange={(v) => set('require_extension', v)}
              label={t('who.requireExtension')}
            />
          )}
          {draft.kind !== 'crm' && (
            <CheckRow
              checked={draft.only_if_seen_today}
              onChange={(v) => set('only_if_seen_today', v)}
              label={t('who.onlySeenToday')}
            />
          )}
          <p className="bg-info-soft text-info rounded-md px-3 py-2 text-sm">
            {t('who.audience', { n: audience })}{' '}
            <span className="text-muted-foreground">
              {t('who.audienceNote')}
            </span>
          </p>
        </Section>

        <Section title={t('send.heading')}>
          {context.automationNumber ? (
            <p className="bg-info-soft text-foreground rounded-md px-3 py-2 text-sm">
              {t('send.automationNumber', { number: context.automationNumber })}
            </p>
          ) : null}
          {numbers.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {t('send.noNumbers')}
            </p>
          ) : (
            <div className="space-y-1">
              <Select
                value={draft.channel_id}
                onValueChange={(id) =>
                  setDraft((d) =>
                    seedMessage(
                      { ...d, channel_id: id ? String(id) : null },
                      numbers,
                      defaultMessage
                    )
                  )
                }
              >
                <SelectTrigger
                  className="w-full sm:max-w-sm"
                  aria-label={t('send.number')}
                  aria-invalid={!!errorFor('channel')}
                >
                  <SelectValue>
                    {number ? numberLabel(number) : t('send.choose')}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {numbers.map((n) => (
                    <SelectItem key={n.id} value={n.id}>
                      {numberLabel(n)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {fieldError('channel')}
              {number && (
                <p className="text-muted-foreground text-xs">
                  {number.usesTemplate
                    ? t('send.modeTemplate')
                    : t('send.modeText')}
                </p>
              )}
            </div>
          )}

          {number && !number.usesTemplate && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="staff-alert-message">
                    {t('send.message')}
                  </Label>
                  <span
                    dir="ltr"
                    className="text-muted-foreground text-xs tabular-nums"
                  >
                    {t('send.counter', {
                      n: draft.message_text.length,
                      max: STAFF_ALERT_LIMITS.messageMax,
                    })}
                  </span>
                </div>
                <Textarea
                  id="staff-alert-message"
                  ref={messageRef}
                  rows={4}
                  dir="auto"
                  value={draft.message_text}
                  maxLength={STAFF_ALERT_LIMITS.messageMax}
                  aria-invalid={!!errorFor('message')}
                  onChange={(e) => set('message_text', e.target.value)}
                />
                {fieldError('message')}
              </div>
              <div
                role="group"
                aria-label={t('send.insert')}
                className="flex flex-wrap gap-1.5"
              >
                {STAFF_ALERT_PLACEHOLDERS.map((key) => (
                  <Tooltip key={key}>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          dir="ltr"
                          className="font-mono"
                          onClick={() => insertToken(key)}
                        />
                      }
                    >
                      {`{${key}}`}
                    </TooltipTrigger>
                    <TooltipContent>
                      {t(`placeholderHints.${key}`)}
                    </TooltipContent>
                  </Tooltip>
                ))}
              </div>
              <div className="space-y-1.5">
                <p className="text-sm font-medium">{t('send.preview')}</p>
                <div className="bg-card-2 rounded-lg p-3">
                  <p
                    dir="auto"
                    className="bg-wa-bubble-out max-w-md rounded-lg px-3 py-2 text-sm break-words whitespace-pre-wrap"
                  >
                    {preview}
                  </p>
                </div>
                <p className="text-muted-foreground text-xs">
                  {t('send.previewHint')}
                </p>
              </div>
            </div>
          )}

          {number?.usesTemplate &&
            (templates.length === 0 ? (
              <p className="bg-warning-soft text-warning rounded-md px-3 py-2 text-sm">
                {t('send.noTemplates')}
              </p>
            ) : (
              <div className="space-y-3">
                <div className="space-y-1">
                  <Select
                    value={template?.id ?? null}
                    onValueChange={(id) => {
                      const next = templates.find((x) => x.id === id);
                      if (next) setDraft((d) => chooseTemplate(d, next));
                    }}
                  >
                    <SelectTrigger
                      className="w-full sm:max-w-sm"
                      aria-label={t('send.template')}
                      aria-invalid={!!errorFor('template')}
                    >
                      <SelectValue>
                        {template
                          ? templateLabel(template)
                          : t('send.chooseTemplate')}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {templates.map((x) => (
                        <SelectItem key={x.id} value={x.id}>
                          {templateLabel(x)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {fieldError('template')}
                  {templateProblem && (
                    <p
                      className="bg-warning-soft text-warning rounded-md px-3 py-2 text-sm"
                      role="alert"
                    >
                      {t(`send.templateProblems.${templateProblem}`)}
                    </p>
                  )}
                </div>
                {template && (
                  <>
                    <div className="space-y-1.5">
                      <p className="text-sm font-medium">
                        {t('send.templateBody')}
                      </p>
                      <p
                        dir="auto"
                        className="bg-card-2 rounded-lg p-3 text-sm whitespace-pre-wrap"
                      >
                        {template.body_text}
                      </p>
                    </div>
                    {variableCount > 0 && (
                      <div className="space-y-2">
                        <p className="text-sm font-medium">
                          {t('send.variables')}
                        </p>
                        {variableKeys.map((key, i) => {
                          const value = draft.template_params[i];
                          return (
                            <div key={key} className="flex items-center gap-2">
                              <span
                                dir="ltr"
                                className="text-muted-foreground min-w-12 font-mono text-sm break-all"
                              >
                                {`{{${key}}}`}
                              </span>
                              <Select
                                value={value ?? null}
                                onValueChange={(v) =>
                                  v &&
                                  set(
                                    'template_params',
                                    setTemplateParam(
                                      draft.template_params,
                                      i,
                                      v as StaffAlertPlaceholder,
                                      variableCount
                                    )
                                  )
                                }
                              >
                                <SelectTrigger
                                  className="w-full sm:max-w-xs"
                                  aria-label={t('send.variable', { name: key })}
                                >
                                  <SelectValue>
                                    {value
                                      ? t(`placeholderHints.${value}`)
                                      : t('send.chooseValue')}
                                  </SelectValue>
                                </SelectTrigger>
                                <SelectContent>
                                  {STAFF_ALERT_PLACEHOLDERS.map((key) => (
                                    <SelectItem key={key} value={key}>
                                      <span dir="ltr" className="font-mono">
                                        {`{${key}}`}
                                      </span>
                                      <span className="text-muted-foreground">
                                        {t(`placeholderHints.${key}`)}
                                      </span>
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          );
                        })}
                        {fieldError('templateParams')}
                      </div>
                    )}
                  </>
                )}
              </div>
            ))}
        </Section>

        {testResult && (
          <div
            role="status"
            className={cn(
              'rounded-md px-3 py-2 text-sm',
              testResult.ok
                ? 'bg-success-soft text-success'
                : 'bg-destructive-soft text-destructive'
            )}
          >
            {testResult.ok ? (
              <>
                <p className="font-medium">
                  {testResult.from
                    ? tSa(
                        context.automationNumber
                          ? 'testSentFromNumber'
                          : 'testSentFrom',
                        { number: testResult.from }
                      )
                    : t('footer.testSent')}
                </p>
                <p dir="auto" className="mt-1 whitespace-pre-wrap">
                  {testResult.text}
                </p>
              </>
            ) : (
              <p>
                {t('footer.testFailed')} {tSa(`errors.${testResult.key}`)}
                {testResult.detail ? ` (${testResult.detail})` : ''}
              </p>
            )}
          </div>
        )}
      </div>

      {formError && (
        <p
          role="alert"
          className="bg-destructive-soft text-destructive shrink-0 rounded-md px-3 py-2 text-sm"
        >
          {formError}
          {formDetail && (
            <span
              dir="auto"
              className="text-muted-foreground mt-0.5 block text-xs"
            >
              {formDetail}
            </span>
          )}
        </p>
      )}

      <DialogFooter className="shrink-0 sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={draft.enabled}
              onCheckedChange={(v) => set('enabled', v === true)}
            />
            {t('footer.on')}
          </label>
          <Button
            type="button"
            variant="outline"
            onClick={() => setPreviewOpen(true)}
          >
            {t('footer.preview')}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!context.me.has_number || testing}
            onClick={() => void sendTest()}
          >
            {testing && <Loader2 className="size-4 animate-spin" />}
            {testing ? t('footer.testing') : t('footer.test')}
          </Button>
          {!context.me.has_number && (
            <span className="text-muted-foreground text-xs">
              {t('footer.testNeedsNumber')}
            </span>
          )}
        </div>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            {t('footer.cancel')}
          </Button>
          <Button type="button" disabled={saving} onClick={() => void save()}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {saving ? t('footer.saving') : t('footer.save')}
          </Button>
        </div>
      </DialogFooter>

      <StaffAlertPreviewDialog
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        input={previewOpen ? draftForSave(draft, numbers) : null}
        timezone={context.timezone}
      />
    </DialogContent>
  );
}

/** The row's text status and category are the same values the check reads. */
function templateLabel(x: StaffAlertEditorTemplate): string {
  return x.language ? `${x.name} (${x.language})` : x.name;
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <h3 className="border-border border-b pb-1 text-sm font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

function CheckRow({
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
