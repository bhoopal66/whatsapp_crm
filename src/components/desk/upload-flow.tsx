'use client';

/**
 * The Upload screen (release 036), one step at a time:
 *   1. What is it?  2. Which case?  3. Files and their types.
 * The rules of the older single form hold: nothing is pre-selected, a
 * pending document needs its file, a new case needs its company, licence,
 * bank, product and contact. The logic is in `lib/desk/upload-flow.ts`.
 *
 * Each file is its own intake item with its own idempotency key, reused
 * when a send is retried, so a resend after a timeout never files twice.
 * The server stores the bytes and computes the checksum (as before).
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  Check,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clock,
  Copy,
  FilePlus2,
  FileText,
  Info,
  Loader2,
  MessageSquareText,
  X,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import {
  ContactPicker,
  type ContactOption,
} from '@/components/pipelines/contact-picker';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { docTypeLabel } from '@/lib/desk/doc-types';
import { newIdemKey } from '@/lib/desk/intake-form';
import type { DeskBank, ItemKind } from '@/lib/desk/store';
import {
  ACCEPT_ATTR,
  EMPTY_FLOW_DRAFT,
  UPLOAD_STEP_COUNT,
  acceptFiles,
  allDone,
  chipKeys,
  clampStep,
  describeResult,
  draftFromPrefill,
  initialStep,
  prevStep,
  step2Block,
  step3Block,
  submitLabel,
  tagsForFile,
  targetLabel,
  type FileRefusal,
  type FlowDraft,
  type LookupSummary,
  type PriorResult,
  type RowStatus,
  type UploadPrefill,
  type UploadStep,
} from '@/lib/desk/upload-flow';

import { deskApi } from './desk-api';
import { DeskFileDropzone } from './desk-file-picker';
import { DeskSelect } from './desk-select';
import { DisabledHint } from './disabled-hint';
import { useCaseLookup, type CaseLookupState } from './use-case-lookup';
import { useDocTypes } from './use-doc-types';

const NO_FILE_ROW = '__none__';

const KIND_ICON: Record<ItemKind, typeof FileText> = {
  new_case: FilePlus2,
  pending_doc: FileText,
  info: MessageSquareText,
};
const KIND_ORDER: ItemKind[] = ['new_case', 'pending_doc', 'info'];

function summariseLookup(l: CaseLookupState): LookupSummary {
  if (l.status === 'found')
    return {
      status: 'found',
      foundBank: l.found.bankCode,
      foundCaseNumber: l.found.caseNumber,
      foundCompany: l.found.companyName,
    };
  return {
    status: l.status,
    foundBank: null,
    foundCaseNumber: null,
    foundCompany: null,
  };
}

function bankLabel(banks: readonly DeskBank[], code: string | null) {
  if (code === null) return null;
  return banks.find((b) => b.bankCode === code)?.bankName ?? code;
}

export function UploadFlow({
  banks,
  prefill,
}: {
  banks: readonly DeskBank[];
  prefill: UploadPrefill | null;
}) {
  const docTypes = useDocTypes();
  const chips = useMemo(() => chipKeys(docTypes), [docTypes]);

  const [draft, setDraft] = useState<FlowDraft>(() =>
    draftFromPrefill(prefill)
  );
  const [step, setStep] = useState<UploadStep>(() => initialStep(prefill));
  const [contact, setContact] = useState<ContactOption | null>(null);
  const [status, setStatus] = useState<Record<string, RowStatus>>({});
  const [refused, setRefused] = useState<
    { name: string; reason: FileRefusal }[]
  >([]);
  const [busy, setBusy] = useState(false);
  // The bytes and one idempotency key per file row, kept out of state.
  const files = useRef(new Map<string, File>());
  const keys = useRef(new Map<string, string>());
  const prior = useRef<PriorResult | null>(null);

  const lookupState = useCaseLookup(
    draft.kind === 'new_case' ? '' : draft.caseRef
  );
  const lookup = useMemo(() => summariseLookup(lookupState), [lookupState]);
  // A prefilled case goes straight to step 3 while its lookup is running.
  const holdPrefill =
    prefill !== null && step === 3 && lookup.status === 'loading';
  const shown = holdPrefill ? 3 : clampStep(step, draft, lookup);

  const set = <K extends keyof FlowDraft>(k: K, v: FlowDraft[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));

  const rowIds = draft.files.length
    ? draft.files.map((f) => f.id)
    : [NO_FILE_ROW];
  const rows = rowIds.map((id) => status[id] ?? { phase: 'waiting' as const });
  const finished = busy === false && allDone(rows);

  const addFiles = useCallback((list: File[]) => {
    setDraft((d) => {
      const { accepted, refused: no } = acceptFiles(list, d.files.length);
      setRefused(no);
      const added = accepted.map((f) => {
        const id = crypto.randomUUID();
        files.current.set(id, f);
        keys.current.set(id, newIdemKey());
        return { id, name: f.name, docKey: '' };
      });
      return { ...d, files: [...d.files, ...added] };
    });
  }, []);

  const removeFile = (id: string) => {
    files.current.delete(id);
    keys.current.delete(id);
    setStatus((s) => {
      const { [id]: _gone, ...rest } = s;
      void _gone;
      return rest;
    });
    setDraft((d) => ({ ...d, files: d.files.filter((f) => f.id !== id) }));
  };

  const setDocKey = (id: string, key: string) =>
    setDraft((d) => ({
      ...d,
      files: d.files.map((f) =>
        f.id === id ? { ...f, docKey: f.docKey === key ? '' : key } : f
      ),
    }));

  const reset = () => {
    files.current.clear();
    keys.current.clear();
    prior.current = null;
    setDraft(EMPTY_FLOW_DRAFT);
    setContact(null);
    setStatus({});
    setRefused([]);
    setStep(1);
  };

  const submit = async () => {
    setBusy(true);
    const isNew = draft.kind === 'new_case';
    for (const id of rowIds) {
      if (status[id]?.phase === 'done') continue;
      const row = draft.files.find((f) => f.id === id) ?? null;
      if (!keys.current.has(id)) keys.current.set(id, newIdemKey());
      const tags = tagsForFile(draft, row, prior.current, lookup.foundBank);
      const form = new FormData();
      form.set('idemKey', keys.current.get(id)!);
      for (const [k, v] of Object.entries(tags)) if (v !== null) form.set(k, v);
      const file = files.current.get(id);
      if (file) form.set('file', file);
      setStatus((s) => ({ ...s, [id]: { phase: 'sending' } }));
      const r = await deskApi.submit(form);
      if (!r.ok) {
        setStatus((s) => ({
          ...s,
          [id]: { phase: 'error', message: r.error },
        }));
        // A new case must exist before its other files can join it.
        if (isNew) break;
        continue;
      }
      if (isNew && prior.current === null)
        prior.current = { state: r.data.state, caseNumber: r.data.caseNumber };
      setStatus((s) => ({
        ...s,
        [id]: {
          phase: 'done',
          item: r.data,
          wasNewCase: tags.kind === 'new_case',
        },
      }));
    }
    setBusy(false);
  };

  const target = targetLabel(draft, lookup);
  const left = {
    ...draft,
    files: draft.files.filter((f) => status[f.id]?.phase !== 'done'),
  };

  if (finished)
    return (
      <Results
        rows={rowIds.map((id) => ({
          id,
          name: draft.files.find((f) => f.id === id)?.name ?? null,
          status: status[id] as Extract<RowStatus, { phase: 'done' }>,
        }))}
        banks={banks}
        onAgain={reset}
      />
    );

  return (
    <Card>
      <CardContent className="space-y-4">
        <StepHeader
          step={shown}
          onBack={shown > 1 ? () => setStep(prevStep(shown)) : null}
          busy={busy}
        />
        {shown === 1 && (
          <StepKind
            kind={draft.kind}
            onPick={(k) => {
              set('kind', k);
              setStep(2);
            }}
          />
        )}
        {shown === 2 && (
          <StepCase
            draft={draft}
            set={set}
            banks={banks}
            lookup={lookupState}
            summary={lookup}
            contact={contact}
            onContact={(c) => {
              setContact(c);
              set('contactId', c?.id ?? null);
            }}
            onNext={() => setStep(3)}
          />
        )}
        {shown === 3 && (
          <StepFiles
            draft={draft}
            chips={chips}
            banks={banks}
            lookup={lookup}
            target={target}
            label={submitLabel(left, target.target, target.company)}
            status={status}
            busy={busy}
            refused={refused}
            onAdd={addFiles}
            onRemove={removeFile}
            onDocKey={setDocKey}
            onNote={(v) => set('note', v)}
            onChangeCase={() => setStep(2)}
            onSubmit={() => void submit()}
          />
        )}
      </CardContent>
    </Card>
  );
}

// ---------- header ----------

function StepHeader({
  step,
  onBack,
  busy,
}: {
  step: UploadStep;
  onBack: (() => void) | null;
  busy: boolean;
}) {
  const t = useTranslations('DeskUpload');
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted-foreground text-xs font-medium">
          {t('step', { step, total: UPLOAD_STEP_COUNT })}
        </p>
        {onBack && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onBack}
            disabled={busy}
          >
            <ArrowLeft aria-hidden />
            {t('back')}
          </Button>
        )}
      </div>
      <div className="flex gap-1" aria-hidden>
        {Array.from({ length: UPLOAD_STEP_COUNT }, (_, i) => (
          <span
            key={i}
            className={`h-1 flex-1 rounded-full ${
              i < step ? 'bg-primary' : 'bg-muted'
            }`}
          />
        ))}
      </div>
      <h3 className="text-base font-semibold">{t(`stepTitle.${step}`)}</h3>
    </div>
  );
}

// ---------- step 1 ----------

function StepKind({
  kind,
  onPick,
}: {
  kind: ItemKind | '';
  onPick: (k: ItemKind) => void;
}) {
  const t = useTranslations('DeskUpload');
  return (
    <div className="grid gap-2" role="radiogroup" aria-label={t('stepTitle.1')}>
      {KIND_ORDER.map((k) => {
        const Icon = KIND_ICON[k];
        return (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={kind === k}
            onClick={() => onPick(k)}
            className={`flex min-h-16 w-full items-start gap-3 rounded-lg border p-3 text-left ${
              kind === k
                ? 'border-primary bg-primary/5'
                : 'border-input bg-card hover:bg-muted'
            }`}
          >
            <Icon aria-hidden className="mt-0.5 size-5 shrink-0" />
            <span className="min-w-0">
              <span className="block text-sm font-semibold">
                {t(`kind.${k}.title`)}
              </span>
              <span className="text-muted-foreground block text-sm">
                {t(`kind.${k}.hint`)}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---------- step 2 ----------

function LookupLine({
  lookup,
  banks,
}: {
  lookup: CaseLookupState;
  banks: readonly DeskBank[];
}) {
  const t = useTranslations('DeskUpload');
  if (lookup.status === 'idle') return null;
  let tone: 'ok' | 'warn' | 'info' | 'busy' = 'info';
  let text: string;
  switch (lookup.status) {
    case 'found':
      tone = 'ok';
      text = t('lookup.found', {
        number: lookup.found.caseNumber ?? lookup.found.caseId.slice(0, 8),
        company: lookup.found.companyName ?? '-',
        bank: bankLabel(banks, lookup.found.bankCode) ?? '-',
      });
      break;
    case 'typing':
      tone = lookup.ref.kind === 'incomplete' ? 'info' : 'warn';
      text = t(`lookup.typing.${lookup.ref.kind}`);
      break;
    case 'loading':
      tone = 'busy';
      text = t('lookup.looking');
      break;
    case 'not_found':
      tone = 'warn';
      text = t('lookup.notFound');
      break;
    case 'unavailable':
      text = t('lookup.unavailable');
      break;
    default:
      tone = 'warn';
      text = t('lookup.error');
  }
  const Icon =
    tone === 'ok'
      ? CircleCheck
      : tone === 'warn'
        ? CircleAlert
        : tone === 'busy'
          ? Loader2
          : Info;
  return (
    <p
      role="status"
      aria-live="polite"
      className={`flex items-start gap-1.5 text-sm ${
        tone === 'ok'
          ? 'text-success font-medium'
          : tone === 'warn'
            ? 'text-warning'
            : 'text-muted-foreground'
      }`}
    >
      <Icon
        aria-hidden
        className={`mt-0.5 size-4 shrink-0 ${tone === 'busy' ? 'animate-spin' : ''}`}
      />
      <span className="min-w-0 break-words">{text}</span>
    </p>
  );
}

function StepCase({
  draft,
  set,
  banks,
  lookup,
  summary,
  contact,
  onContact,
  onNext,
}: {
  draft: FlowDraft;
  set: <K extends keyof FlowDraft>(k: K, v: FlowDraft[K]) => void;
  banks: readonly DeskBank[];
  lookup: CaseLookupState;
  summary: LookupSummary;
  contact: ContactOption | null;
  onContact: (c: ContactOption | null) => void;
  onNext: () => void;
}) {
  const t = useTranslations('DeskUpload');
  const block = step2Block(draft, summary);
  const isNew = draft.kind === 'new_case';
  const bankField = (
    <div className="space-y-1.5">
      <Label htmlFor="up-bank">
        {isNew ? t('fields.bank') : t('fields.bankOptional')}
      </Label>
      <DeskSelect
        id="up-bank"
        value={draft.bankCode}
        onChange={(v) => set('bankCode', v)}
        noneLabel={t('fields.bankNone')}
        placeholder={t('fields.bankPlaceholder')}
        options={banks.map((b) => ({
          value: b.bankCode,
          label: `${b.bankName}${b.shortCode ? ` (${b.shortCode})` : ''}`,
        }))}
      />
    </div>
  );
  return (
    <div className="space-y-4">
      {isNew ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="up-company">{t('fields.company')}</Label>
            <Input
              id="up-company"
              value={draft.companyName}
              autoComplete="off"
              onChange={(e) => set('companyName', e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="up-licence">{t('fields.licence')}</Label>
            <Input
              id="up-licence"
              value={draft.tradeLicence}
              autoComplete="off"
              onChange={(e) => set('tradeLicence', e.target.value)}
            />
          </div>
          {bankField}
          <div className="space-y-1.5">
            <Label htmlFor="up-product">{t('fields.product')}</Label>
            <Input
              id="up-product"
              value={draft.product}
              autoComplete="off"
              onChange={(e) => set('product', e.target.value)}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>{t('fields.contact')}</Label>
            <ContactPicker
              selected={contact}
              onChange={onContact}
              placeholder={t('fields.contactPlaceholder')}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="up-ref">{t('fields.caseRef')}</Label>
            <Input
              id="up-ref"
              value={draft.caseRef}
              placeholder="TC-26-00412-RAK / 4302RAK5"
              autoComplete="off"
              autoCapitalize="characters"
              onChange={(e) => set('caseRef', e.target.value)}
            />
            <LookupLine lookup={lookup} banks={banks} />
          </div>
          {bankField}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          className="h-10 w-full sm:w-auto"
          disabled={block !== null}
          aria-describedby={block ? 'up-step2-why' : undefined}
          onClick={onNext}
        >
          {t('next')}
        </Button>
        {block && (
          <DisabledHint id="up-step2-why">
            {block.code === 'newCaseMissing'
              ? t('why.newCaseMissing', {
                  fields: block.fields
                    .map((f) => t(`why.fields.${f}`))
                    .join(', '),
                })
              : t(`why.${block.code}`)}
          </DisabledHint>
        )}
      </div>
    </div>
  );
}

// ---------- step 3 ----------

function StepFiles({
  draft,
  chips,
  banks,
  lookup,
  target,
  label,
  status,
  busy,
  refused,
  onAdd,
  onRemove,
  onDocKey,
  onNote,
  onChangeCase,
  onSubmit,
}: {
  draft: FlowDraft;
  chips: readonly string[];
  banks: readonly DeskBank[];
  lookup: LookupSummary;
  target: { target: string; company: string };
  label: ReturnType<typeof submitLabel>;
  status: Record<string, RowStatus>;
  busy: boolean;
  refused: { name: string; reason: FileRefusal }[];
  onAdd: (files: File[]) => void;
  onRemove: (id: string) => void;
  onDocKey: (id: string, key: string) => void;
  onNote: (v: string) => void;
  onChangeCase: () => void;
  onSubmit: () => void;
}) {
  const t = useTranslations('DeskUpload');
  const block = step3Block(draft);
  const isNew = draft.kind === 'new_case';
  const bank = bankLabel(banks, draft.bankCode || lookup.foundBank);
  return (
    <div className="space-y-4">
      <div className="bg-card-2 flex items-start justify-between gap-2 rounded-md p-3 text-sm">
        <p className="min-w-0 break-words">
          {isNew
            ? t('summary.newCase', {
                company: target.company,
                bank: bank ?? '-',
              })
            : t('summary.existing', {
                target: target.target,
                company: target.company || '-',
              })}
        </p>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onChangeCase}
          disabled={busy}
        >
          {t('change')}
        </Button>
      </div>

      <DeskFileDropzone
        id="up-files"
        accept={ACCEPT_ATTR}
        onFiles={onAdd}
        disabled={busy}
      />
      {refused.length > 0 && (
        <ul className="text-warning space-y-0.5 text-sm" role="alert">
          {refused.map((r, i) => (
            <li key={`${r.name}-${i}`} className="flex gap-1.5">
              <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 break-words">
                {t(`refused.${r.reason}`, { name: r.name })}
              </span>
            </li>
          ))}
        </ul>
      )}

      {draft.files.length > 0 && (
        <ul className="space-y-3">
          {draft.files.map((f) => (
            <FileRowCard
              key={f.id}
              id={f.id}
              name={f.name}
              docKey={f.docKey}
              chips={chips}
              status={status[f.id] ?? { phase: 'waiting' }}
              busy={busy}
              onRemove={() => onRemove(f.id)}
              onDocKey={(k) => onDocKey(f.id, k)}
            />
          ))}
        </ul>
      )}
      {draft.files.length === 0 && status[NO_FILE_ROW]?.phase === 'error' && (
        <p className="text-destructive flex gap-1.5 text-sm" role="alert">
          <CircleX aria-hidden className="mt-0.5 size-4 shrink-0" />
          {(status[NO_FILE_ROW] as { message: string }).message}
        </p>
      )}

      <div className="space-y-1.5">
        <Label htmlFor="up-note">
          {draft.kind === 'info' ? t('fields.noteInfo') : t('fields.note')}
        </Label>
        <Textarea
          id="up-note"
          rows={2}
          value={draft.note}
          disabled={busy}
          onChange={(e) => onNote(e.target.value)}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          className="h-10 w-full sm:w-auto"
          onClick={onSubmit}
          disabled={busy || block !== null}
          aria-describedby={block ? 'up-step3-why' : undefined}
        >
          {busy && <Loader2 aria-hidden className="animate-spin" />}
          {busy ? t('sending') : t(`submit.${label.key}`, label.values)}
        </Button>
        {block && (
          <DisabledHint id="up-step3-why">{t(`why.${block}`)}</DisabledHint>
        )}
      </div>
    </div>
  );
}

function FileRowCard({
  id,
  name,
  docKey,
  chips,
  status,
  busy,
  onRemove,
  onDocKey,
}: {
  id: string;
  name: string;
  docKey: string;
  chips: readonly string[];
  status: RowStatus;
  busy: boolean;
  onRemove: () => void;
  onDocKey: (key: string) => void;
}) {
  const t = useTranslations('DeskUpload');
  const done = status.phase === 'done';
  return (
    <li className="space-y-2 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <FileText
          aria-hidden
          className="text-muted-foreground size-4 shrink-0"
        />
        <span
          className="min-w-0 flex-1 truncate text-sm font-medium"
          title={name}
        >
          {name}
        </span>
        {done ? (
          <span className="text-success flex items-center gap-1 text-xs font-medium">
            <Check aria-hidden className="size-4" />
            {t('rowDone')}
          </span>
        ) : (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={t('remove', { name })}
            disabled={busy}
            onClick={onRemove}
          >
            <X aria-hidden className="size-4" />
          </Button>
        )}
      </div>
      <div
        role="radiogroup"
        aria-label={t('docTypeFor', { name })}
        className="flex flex-wrap gap-2"
      >
        {chips.map((k) => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={docKey === k}
            disabled={busy || done}
            onClick={() => onDocKey(k)}
            id={`${id}-${k}`}
            className={`min-h-9 rounded-full border px-3 text-sm disabled:opacity-60 ${
              docKey === k
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-input bg-card hover:bg-muted'
            }`}
          >
            {docTypeLabel(k)}
          </button>
        ))}
      </div>
      {status.phase === 'error' && (
        <p className="text-destructive flex gap-1.5 text-sm" role="alert">
          <CircleX aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">
            {t('rowError', { message: status.message })}
          </span>
        </p>
      )}
    </li>
  );
}

// ---------- results ----------

function Results({
  rows,
  banks,
  onAgain,
}: {
  rows: {
    id: string;
    name: string | null;
    status: Extract<RowStatus, { phase: 'done' }>;
  }[];
  banks: readonly DeskBank[];
  onAgain: () => void;
}) {
  const t = useTranslations('DeskUpload');
  const tr = useTranslations('Desk');
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('copied', { code: text }));
    } catch {
      toast.error(t('copyFailed'));
    }
  };
  return (
    <Card>
      <CardContent className="space-y-4">
        <h3 className="text-base font-semibold" role="status">
          {t('results.title', { count: rows.length })}
        </h3>
        <ul className="space-y-3">
          {rows.map(({ id, name, status }) => {
            const v = describeResult(status.item, status.wasNewCase);
            const item = status.item;
            const Icon =
              v.outcome === 'queued'
                ? Clock
                : v.outcome === 'rejected'
                  ? CircleX
                  : v.outcome === 'duplicate'
                    ? Copy
                    : CircleCheck;
            const bank = bankLabel(banks, item.queueBankCode);
            const reason = v.reason ? tr(`reason.${v.reason}`) : '';
            const params = {
              name: name ?? t('results.noName'),
              number: item.caseNumber ?? '',
              code: item.captionCode ?? '',
              bank: bank ?? '',
              reason,
            };
            return (
              <li key={id} className="space-y-1.5 rounded-lg border p-3">
                <p className="flex items-center gap-1.5 text-sm font-semibold">
                  <Icon
                    aria-hidden
                    className={`size-4 shrink-0 ${
                      v.outcome === 'rejected'
                        ? 'text-destructive'
                        : v.outcome === 'queued'
                          ? 'text-warning'
                          : 'text-success'
                    }`}
                  />
                  {t(`results.${v.outcome}.title`)}
                </p>
                <p className="text-sm break-words">
                  {v.outcome === 'queued'
                    ? t(
                        bank
                          ? 'results.queued.bodyBank'
                          : 'results.queued.bodyNoBank',
                        params
                      )
                    : t(`results.${v.outcome}.body`, params)}
                </p>
                <p className="text-muted-foreground text-sm">
                  {t(`results.${v.outcome}.next`, params)}
                </p>
                <div className="flex flex-wrap gap-2 pt-1">
                  {v.copyText && (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-10"
                      onClick={() => void copy(v.copyText!)}
                    >
                      <Copy aria-hidden />
                      {t('copyCode')}
                    </Button>
                  )}
                  {item.caseId && (
                    <Link
                      href={`/cases/${item.caseId}`}
                      className="border-input hover:bg-muted inline-flex h-10 items-center rounded-md border px-3 text-sm"
                    >
                      {t('openCase')}
                    </Link>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        <Button
          type="button"
          className="h-10 w-full sm:w-auto"
          onClick={onAgain}
        >
          {t('again')}
        </Button>
      </CardContent>
    </Card>
  );
}
