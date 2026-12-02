'use client';

/**
 * The item in focus in the sorting queue: why it is here, what it is
 * (three chips), which case (search, nothing pre-selected), then File.
 * Reject and "Ask uploader" sit beside. Enter files and R opens reject
 * when the keyboard is not in a field.
 */
import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CircleAlert,
  Files,
  Loader2,
  Search,
  Sparkles,
  Star,
  XCircle,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import {
  ContactPicker,
  type ContactOption,
} from '@/components/pipelines/contact-picker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { mergeCandidates } from '@/lib/desk/case-search';
import { docTypeLabel } from '@/lib/desk/doc-types';
import { newCaseMissing, rejectBlock } from '@/lib/desk/form-hints';
import { formatAge } from '@/lib/desk/intake-form';
import {
  REJECT_CHIPS,
  batchGroup,
  batchKind,
  buildRejectReason,
  companyMismatch,
  docTypeChips,
  sortingFileBlock,
  sortingKeyAction,
  sortingReasonKey,
  suggestionToCandidate,
  typedCaseNumberMatches,
  type CaseSuggestion,
  type RejectChip,
} from '@/lib/desk/sorting';
import type { JudgeSuggestions } from '@/lib/desk/judge-ui';
import type { DeskBank, ItemKind, QueueItem } from '@/lib/desk/store';
import type { TrayCandidate } from '@/lib/desk/tray';

import { AskUploader } from './ask-uploader';
import { deskApi } from './desk-api';
import { DisabledHint } from './disabled-hint';
import { useCaseLookup } from './use-case-lookup';
import { JudgeHints } from './judge-hints';
import { useDocTypes } from './use-doc-types';
import { useSortingCaseSearch } from './use-sorting-case-search';

export interface FiledResult {
  itemId: string;
  name: string | null;
  ok: boolean;
  /** Plain words: the state it reached, with the case number, or the refusal. */
  text: string;
}

export function bankLabel(banks: readonly DeskBank[], code: string | null) {
  if (!code) return null;
  const b = banks.find((x) => x.bankCode === code);
  return b ? b.shortCode || b.bankName : code;
}

function Chip({
  pressed,
  onClick,
  children,
  disabled,
}: {
  pressed: boolean;
  onClick: () => void;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={pressed ? 'default' : 'outline'}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

const KINDS: ItemKind[] = ['new_case', 'pending_doc', 'info'];

export function SortPanel({
  item,
  items,
  banks,
  suggestions,
  judge = null,
  onDone,
}: {
  item: QueueItem;
  /** The whole queue, to find items that can be filed together. */
  items: readonly QueueItem[];
  banks: readonly DeskBank[];
  suggestions: readonly CaseSuggestion[];
  /** What Jev read in the file (suggestions only), or null. */
  judge?: JudgeSuggestions | null;
  onDone: (results: FiledResult[]) => void;
}) {
  const t = useTranslations('DeskSorting');
  const td = useTranslations('Desk');
  const docTypes = useDocTypes();
  const [busy, setBusy] = useState(false);

  // What it is. The uploader's own choice is shown, never a case.
  const [kind, setKind] = useState<ItemKind | null>(item.kind);
  const [docKey, setDocKey] = useState(item.docKey ?? '');

  // Which case: nothing selected until the sorter picks one.
  const [q, setQ] = useState('');
  const search = useSortingCaseSearch(q);
  const refLookup = useCaseLookup(item.caseRef ?? '');
  const [picked, setPicked] = useState<TrayCandidate | null>(null);
  const [confirm, setConfirm] = useState('');

  // New case.
  const [licence, setLicence] = useState(item.tradeLicence ?? '');
  const [legalName, setLegalName] = useState(item.companyName ?? '');
  const [bankCode, setBankCode] = useState(
    item.bankCode ?? item.queueBankCode ?? ''
  );
  const [product, setProduct] = useState(item.product ?? '');
  const [contact, setContact] = useState<ContactOption | null>(null);

  // Reject.
  const [rejectOpen, setRejectOpen] = useState(false);
  const [chip, setChip] = useState<RejectChip | null>(null);
  const [other, setOther] = useState('');
  const rejectRef = useRef<HTMLTextAreaElement>(null);

  const refCandidate: TrayCandidate[] =
    refLookup.status === 'found'
      ? [
          {
            caseId: refLookup.found.caseId,
            caseNumber: refLookup.found.caseNumber,
            bankCode: refLookup.found.bankCode ?? '',
            company: refLookup.found.companyName ?? '',
            product: refLookup.found.product,
            why: [],
          },
        ]
      : [];
  const found = search.status === 'done' ? search.results : [];
  const candidates = mergeCandidates(refCandidate, found);
  const suggested = suggestions.map(suggestionToCandidate);

  const mismatch =
    picked !== null && companyMismatch(item.companyName, picked.company);
  const fileBlocked = sortingFileBlock({
    hasCase: picked !== null,
    hasKind: kind === 'pending_doc' || kind === 'info',
    fileMissing: kind === 'pending_doc' && !item.hasFile,
    mismatch,
    confirmed: typedCaseNumberMatches(confirm, picked?.caseNumber ?? null),
  });
  const newMissing = newCaseMissing({
    legalName,
    licence,
    bankCode,
    product,
    hasContact: contact !== null,
  });
  const rejectReason = buildRejectReason(
    chip ? t(`reject.chips.${chip}`) : null,
    other
  );
  const rejectBlocked = rejectBlock(rejectReason);

  const fileKind: 'pending_doc' | 'info' =
    kind === 'info' ? 'info' : 'pending_doc';
  const group =
    kind !== 'new_case' && picked && fileBlocked === null
      ? batchGroup(items, item, {
          caseNumber: picked.caseNumber,
          company: picked.company,
        })
      : [];

  const resultText = (d: {
    state: string;
    caseNumber?: string | null;
  }): string =>
    d.caseNumber
      ? `${td(`state.${d.state}`)} · ${d.caseNumber}`
      : td(`state.${d.state}`);

  const run = async (
    op: () => Promise<{
      ok: boolean;
      error?: string;
      data?: { state: string; caseNumber?: string | null };
    }>
  ) => {
    setBusy(true);
    const r = await op();
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error ?? t('failed'));
      return;
    }
    const text = resultText(r.data!);
    toast.success(text);
    onDone([{ itemId: item.itemId, name: item.originalName, ok: true, text }]);
  };

  const doFile = () => {
    if (fileBlocked !== null || !picked || busy) return;
    void run(() =>
      deskApi.file(item.itemId, {
        caseId: picked.caseId,
        kind: fileKind,
        docKey: docKey.trim() || null,
      })
    );
  };

  const doOpenCase = () => {
    if (newMissing.length > 0 || !contact || busy) return;
    void run(() =>
      deskApi.newCase(item.itemId, {
        tradeLicence: licence.trim(),
        legalName: legalName.trim(),
        bankCode,
        product: product.trim(),
        contactId: contact.id,
      })
    );
  };

  const doReject = () => {
    if (rejectBlocked !== null || busy) return;
    void run(() => deskApi.reject(item.itemId, rejectReason));
  };

  // One call per item, each audited by the server; every one is listed.
  const doBatch = async () => {
    if (!picked || group.length < 2 || busy) return;
    setBusy(true);
    const results: FiledResult[] = [];
    for (const g of group) {
      const isMe = g.itemId === item.itemId;
      const r = await deskApi.file(g.itemId, {
        caseId: picked.caseId,
        kind: isMe ? fileKind : batchKind(g, fileKind),
        docKey: isMe ? docKey.trim() || null : g.docKey,
      });
      results.push({
        itemId: g.itemId,
        name: g.originalName,
        ok: r.ok,
        text: r.ok ? resultText(r.data) : r.error,
      });
    }
    setBusy(false);
    onDone(results);
  };

  // Enter files (or opens the case) and R opens reject, outside fields.
  const live = useRef({ doFile, doOpenCase, kind });
  useEffect(() => {
    live.current = { doFile, doOpenCase, kind };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const a = sortingKeyAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        targetTag: el?.tagName ?? null,
        editable: el?.isContentEditable ?? false,
      });
      if (a === 'file') {
        e.preventDefault();
        if (live.current.kind === 'new_case') live.current.doOpenCase();
        else live.current.doFile();
      } else if (a === 'reject') {
        e.preventDefault();
        setRejectOpen(true);
        setTimeout(() => rejectRef.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const reasonKey = sortingReasonKey(item.queueReason, item.kind);
  const id = item.itemId;
  const pick = (c: TrayCandidate) => {
    setPicked(c);
    setConfirm('');
  };

  return (
    <div className="space-y-4">
      <div
        className="bg-warning-soft text-foreground flex items-start gap-2 rounded-md p-3 text-sm"
        role="note"
      >
        <AlertTriangle aria-hidden className="text-warning mt-0.5 size-4" />
        <p>
          <span className="font-medium">{t('why.label')} </span>
          {t(`why.${reasonKey}`, { name: item.uploaderName ?? t('why.uploader') })}
        </p>
      </div>

      {judge && (
        <JudgeHints
          s={judge}
          onUseKind={(k) => setKind(k)}
          onUseDocType={(key) => {
            setKind('pending_doc');
            setDocKey(key);
          }}
        />
      )}

      <p className="text-muted-foreground text-xs">
        {[
          item.originalName,
          bankLabel(banks, item.queueBankCode) ?? td('noBankQueue'),
          formatAge(item.ageSeconds),
          item.docKey ? docTypeLabel(item.docKey) : null,
          item.caseRef,
          item.companyName,
          item.note,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>

      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">{t('kind.legend')}</legend>
        <div className="flex flex-wrap gap-2">
          {KINDS.map((k) => (
            <Chip
              key={k}
              pressed={kind === k}
              onClick={() => setKind(kind === k ? null : k)}
            >
              {td(`kind.${k}`)}
            </Chip>
          ))}
        </div>
        <p className="text-muted-foreground text-xs">
          {kind ? t(`kind.hint.${kind}`) : t('kind.none')}
        </p>
      </fieldset>

      {kind !== 'new_case' && (
        <>
          {kind === 'pending_doc' && (
            <fieldset className="space-y-1.5">
              <legend className="text-sm font-medium">
                {t('docType.legend')}
              </legend>
              <div className="flex flex-wrap gap-2">
                {docTypeChips(docTypes, docKey).map((o) => (
                  <Chip
                    key={o.value}
                    pressed={docKey === o.value}
                    onClick={() => setDocKey(docKey === o.value ? '' : o.value)}
                  >
                    {o.label}
                  </Chip>
                ))}
              </div>
              <p className="text-muted-foreground text-xs">
                {t('docType.hint')}
              </p>
            </fieldset>
          )}

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">{t('case.legend')}</legend>
            <p className="text-muted-foreground text-xs">
              {t('case.noneSelected')}
            </p>

            {suggested.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-sm font-medium">{t('suggested.title')}</p>
                {suggestions.map((s, n) => (
                  <CaseRow
                    key={s.caseId}
                    c={suggested[n]!}
                    banks={banks}
                    name={`sort-case-${id}`}
                    checked={picked?.caseId === s.caseId}
                    onPick={() => pick(suggested[n]!)}
                    extra={
                      <>
                        <Badge variant="outline">
                          {s.band === 'strong' ? (
                            <Star aria-hidden />
                          ) : (
                            <Sparkles aria-hidden />
                          )}
                          {t(`suggested.${s.band}`)}
                        </Badge>
                        <span className="text-muted-foreground text-xs">
                          {s.reason}
                        </span>
                      </>
                    }
                  />
                ))}
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={`sort-find-${id}`}>{t('case.findLabel')}</Label>
              <div className="relative">
                <Search
                  aria-hidden
                  className="text-muted-foreground absolute top-2.5 left-2.5 size-4"
                />
                <Input
                  id={`sort-find-${id}`}
                  className="pl-8"
                  value={q}
                  maxLength={100}
                  autoComplete="off"
                  placeholder={t('case.findPlaceholder')}
                  onChange={(e) => setQ(e.target.value)}
                />
              </div>
              <p
                role="status"
                className="text-muted-foreground flex min-h-4 items-center gap-1.5 text-xs"
              >
                {search.status === 'loading' && (
                  <>
                    <Loader2 aria-hidden className="size-3.5 animate-spin" />
                    {t('case.searching')}
                  </>
                )}
                {search.status === 'short' && t('case.short')}
                {search.status === 'error' && (
                  <>
                    <CircleAlert aria-hidden className="size-3.5" />
                    {t('case.error')}
                  </>
                )}
                {search.status === 'done' &&
                  search.results.length === 0 &&
                  t('case.none')}
                {search.status === 'idle' && t('case.hint')}
              </p>
            </div>

            {candidates.length > 0 && (
              <div
                role="radiogroup"
                aria-label={t('case.legend')}
                className="space-y-1.5"
              >
                {candidates.map((c) => (
                  <CaseRow
                    key={c.caseId}
                    c={c}
                    banks={banks}
                    name={`sort-case-${id}`}
                    checked={picked?.caseId === c.caseId}
                    onPick={() => pick(c)}
                    extra={
                      refCandidate.some((r) => r.caseId === c.caseId) ? (
                        <Badge variant="outline">
                          {t('case.fromUploader')}
                        </Badge>
                      ) : null
                    }
                  />
                ))}
              </div>
            )}
          </fieldset>

          {picked && mismatch && (
            <div className="bg-card-2 space-y-1.5 rounded-md p-3 text-sm">
              <p className="text-warning flex items-start gap-1.5">
                <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
                <span>
                  <span className="font-medium">{t('mismatch.word')} </span>
                  {t('mismatch.text', {
                    item: item.companyName ?? '',
                    found: picked.company,
                  })}
                </span>
              </p>
              <Label htmlFor={`sort-confirm-${id}`}>
                {t('mismatch.label', { number: picked.caseNumber ?? '' })}
              </Label>
              <Input
                id={`sort-confirm-${id}`}
                value={confirm}
                autoComplete="off"
                placeholder={picked.caseNumber ?? ''}
                onChange={(e) => setConfirm(e.target.value)}
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              disabled={busy || fileBlocked !== null}
              aria-describedby={fileBlocked ? `sort-why-${id}` : undefined}
              onClick={doFile}
            >
              {picked?.caseNumber
                ? t('file.to', { number: picked.caseNumber })
                : t('file.plain')}
              <kbd className="text-xs opacity-70">↵</kbd>
            </Button>
            {fileBlocked && (
              <DisabledHint id={`sort-why-${id}`}>
                {t(`file.why.${fileBlocked}`)}
              </DisabledHint>
            )}
          </div>

          {group.length >= 2 && picked && (
            <div className="bg-card-2 space-y-2 rounded-md p-3 text-sm">
              <p className="flex items-start gap-1.5">
                <Files aria-hidden className="mt-0.5 size-4 shrink-0" />
                <span>
                  {t('batch.offer', {
                    count: group.length,
                    number: picked.caseNumber ?? '',
                  })}
                </span>
              </p>
              <ul className="text-muted-foreground list-disc ps-5 text-xs">
                {group.map((g) => (
                  <li key={g.itemId}>
                    {g.originalName ?? t('unnamed')} ·{' '}
                    {td(
                      `kind.${g.itemId === id ? fileKind : batchKind(g, fileKind)}`
                    )}
                  </li>
                ))}
              </ul>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void doBatch()}
              >
                {t('batch.button', {
                  count: group.length,
                  number: picked.caseNumber ?? '',
                })}
              </Button>
            </div>
          )}
        </>
      )}

      {kind === 'new_case' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor={`sort-co-${id}`}>{td('fields.company')}</Label>
            <Input
              id={`sort-co-${id}`}
              value={legalName}
              onChange={(e) => setLegalName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`sort-lic-${id}`}>{td('fields.licence')}</Label>
            <Input
              id={`sort-lic-${id}`}
              value={licence}
              onChange={(e) => setLicence(e.target.value)}
            />
          </div>
          <fieldset className="space-y-1.5 sm:col-span-2">
            <legend className="text-sm font-medium">{td('fields.bank')}</legend>
            <div className="flex flex-wrap gap-2">
              {banks.map((b) => (
                <Chip
                  key={b.bankCode}
                  pressed={bankCode === b.bankCode}
                  onClick={() =>
                    setBankCode(bankCode === b.bankCode ? '' : b.bankCode)
                  }
                >
                  {b.shortCode || b.bankName}
                </Chip>
              ))}
            </div>
          </fieldset>
          <div className="space-y-1.5">
            <Label htmlFor={`sort-prod-${id}`}>{td('fields.product')}</Label>
            <Input
              id={`sort-prod-${id}`}
              value={product}
              onChange={(e) => setProduct(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{td('fields.contact')}</Label>
            <ContactPicker
              selected={contact}
              onChange={setContact}
              placeholder={td('fields.contactPlaceholder')}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
            <Button
              disabled={busy || newMissing.length > 0}
              aria-describedby={
                newMissing.length > 0 ? `sort-new-why-${id}` : undefined
              }
              onClick={doOpenCase}
            >
              {td('sort.openCase')}
              <kbd className="text-xs opacity-70">↵</kbd>
            </Button>
            {newMissing.length > 0 && (
              <DisabledHint id={`sort-new-why-${id}`}>
                {t('newCase.missing', {
                  fields: newMissing
                    .map((f) => t(`newCase.fields.${f}`))
                    .join(', '),
                })}
              </DisabledHint>
            )}
          </div>
        </div>
      )}

      <div className="space-y-2 border-t pt-3">
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant={rejectOpen ? 'secondary' : 'outline'}
            aria-expanded={rejectOpen}
            onClick={() => {
              setRejectOpen((o) => !o);
              setTimeout(() => rejectRef.current?.focus(), 0);
            }}
          >
            <XCircle aria-hidden className="size-4" />
            {t('reject.open')}
            <kbd className="text-xs opacity-70">R</kbd>
          </Button>
          <AskUploader item={item} />
        </div>

        {rejectOpen && (
          <div className="bg-card-2 space-y-2 rounded-md p-3">
            <p className="text-sm font-medium">{t('reject.legend')}</p>
            <div className="flex flex-wrap gap-2">
              {REJECT_CHIPS.map((c) => (
                <Chip
                  key={c}
                  pressed={chip === c}
                  onClick={() => setChip(chip === c ? null : c)}
                >
                  {t(`reject.chips.${c}`)}
                </Chip>
              ))}
            </div>
            <Label htmlFor={`sort-other-${id}`}>{t('reject.otherLabel')}</Label>
            <Textarea
              id={`sort-other-${id}`}
              ref={rejectRef}
              rows={2}
              value={other}
              placeholder={t('reject.otherPlaceholder')}
              onChange={(e) => setOther(e.target.value)}
            />
            {rejectBlocked && (
              <DisabledHint id={`sort-reject-why-${id}`}>
                {t('reject.why')}
              </DisabledHint>
            )}
            <Button
              variant="destructive"
              disabled={busy || rejectBlocked !== null}
              aria-describedby={
                rejectBlocked ? `sort-reject-why-${id}` : undefined
              }
              onClick={doReject}
            >
              {t('reject.button')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function CaseRow({
  c,
  banks,
  name,
  checked,
  onPick,
  extra,
}: {
  c: TrayCandidate;
  banks: readonly DeskBank[];
  name: string;
  checked: boolean;
  onPick: () => void;
  extra?: React.ReactNode;
}) {
  const t = useTranslations('DeskSorting');
  const bank = bankLabel(banks, c.bankCode);
  return (
    <label
      className={`flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-sm ${
        checked ? 'border-primary bg-muted' : ''
      }`}
    >
      <input type="radio" name={name} checked={checked} onChange={onPick} />
      <span className="font-mono text-xs">{c.caseNumber}</span>
      <span className="text-muted-foreground text-xs">{t('case.company')}</span>
      <span className="text-foreground min-w-0 break-words">
        {c.company || t('case.notShown')}
      </span>
      <span className="text-muted-foreground text-xs">{t('case.bank')}</span>
      <span className="text-foreground">{bank ?? t('case.notShown')}</span>
      {c.product && (
        <span className="text-muted-foreground text-xs">{c.product}</span>
      )}
      {extra}
    </label>
  );
}
