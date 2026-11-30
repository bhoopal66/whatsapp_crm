'use client';

/**
 * The Sorting queue (package 036 part 3): the waiting items on one side,
 * the item in focus on the other ("Item n of N"). Misfiling guards, all
 * decided in `lib/desk/sort-queue.ts` and `form-hints.ts`: no kind and
 * no case is ever pre-selected (not even the only search result); File
 * needs both; a company mismatch needs the case number typed; reject
 * needs a reason. Every permission is the server's.
 */
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CircleCheck, Search } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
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
import { normaliseCaseRef } from '@/lib/desk/case-ref';
import {
  MAX_COMPANIES,
  classifySearch,
  lookupToCandidate,
  overviewToCandidates,
} from '@/lib/desk/case-search';
import { docTypeLabel, docTypeOptions } from '@/lib/desk/doc-types';
import {
  newCaseMissing,
  rejectBlock,
  sortFileBlock,
} from '@/lib/desk/form-hints';
import {
  groupByDay,
  quickDocTypes,
  reasonSentence,
  type FriendlyText,
} from '@/lib/desk/friendly';
import { sameCompany } from '@/lib/desk/intake-form';
import { DESK_TIME_ZONE, dayHeading, timeText } from '@/lib/desk/my-uploads';
import { queueKeyAction, stepFocus } from '@/lib/desk/queue-keys';
import {
  REJECT_QUICK,
  SORT_KINDS,
  caseLabel,
  caseNumberTyped,
  enterStartsSearch,
  focusAfterAction,
  pickedCase,
  queuePosition,
  quickRejectText,
  searchOutcome,
  searchSequence,
  sortForm,
  sortedLine,
} from '@/lib/desk/sort-queue';
import type {
  DeskBank,
  ItemKind,
  ItemResult,
  QueueItem,
} from '@/lib/desk/store';
import type { TrayCandidate } from '@/lib/desk/tray';

import { deskApi } from './desk-api';
import { DeskSelect } from './desk-select';
import { DisabledHint } from './disabled-hint';
import { FilePreview, PreviewBeside } from './file-preview';
import { JevReads } from './jev-reads';
import { jevMayShow } from '@/lib/desk/judge';
import { LoadFailed } from './load-failed';
import { useDocTypes } from './use-doc-types';

const FOCUS =
  'outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50';

/** What the focused panel offers the Enter / R / N shortcuts (null: off). */
type PanelKeys = {
  file: (() => void) | null;
  reject: (() => void) | null;
  newCase: (() => void) | null;
};

function bankName(banks: readonly DeskBank[], code: string | null) {
  if (!code) return null;
  return banks.find((b) => b.bankCode === code)?.bankName ?? code;
}

export function QueueTab({ banks }: { banks: readonly DeskBank[] }) {
  const t = useTranslations('Desk');
  const tu = useTranslations('DeskFriendly');
  const locale = useLocale();
  const [items, setItems] = useState<QueueItem[] | null>(null);
  // Jev's answers are asked for per upload only while Jev can show any:
  // null = settings not read (yet, or refused), so keep asking.
  const [jevOn, setJevOn] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void deskApi.judge().then((r) => {
      if (live && r.ok) setJevOn(jevMayShow(r.data));
    });
    return () => {
      live = false;
    };
  }, []);
  const [denied, setDenied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [done, setDone] = useState<FriendlyText | null>(null);
  // An action is running: the item list is disabled until it answers.
  const [busy, setBusy] = useState(false);
  // The item on screen now, read when an action finishes (it may have
  // moved since the action started).
  const focusedRef = useRef<string | null>(null);
  const paneRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(
    (): Promise<QueueItem[] | null> =>
      deskApi.queue().then((r) => {
        if (r.ok) {
          setItems(r.data);
          setDenied(false);
          setFailed(false);
          return r.data;
        }
        if (r.code === 'NOT_ALLOWED') {
          setDenied(true);
          setItems([]);
          setFailed(false);
        } else {
          setFailed(true);
          toast.error(r.error);
        }
        return null;
      }),
    []
  );

  // Day groups, newest day first; the flat order is the one "Item n of
  // N" and the next-item focus follow, so both match the list on screen.
  const groups = useMemo(
    () => groupByDay(items ?? [], new Date(), DESK_TIME_ZONE),
    [items]
  );
  const ordered = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  // The first item is in focus until the sorter picks another (an item
  // in focus is not a choice: nothing on it is pre-selected).
  const focused =
    ordered.find((i) => i.itemId === focusId) ?? ordered[0] ?? null;
  useEffect(() => {
    focusedRef.current = focused?.itemId ?? null;
  });

  useEffect(() => {
    void load();
  }, [load]);

  const onDone = async (itemId: string, result: ItemResult) => {
    const before = ordered;
    setDone(sortedLine(result));
    const after = await load();
    if (!after) return;
    const next = groupByDay(after, new Date(), DESK_TIME_ZONE).flatMap(
      (g) => g.items
    );
    // A late answer leaves the sorter where they are if they moved on.
    const step = focusAfterAction(focusedRef.current, before, itemId, next);
    if (!step.move) return;
    setFocusId(step.focusId);
    requestAnimationFrame(() => paneRef.current?.focus());
  };

  // Keyboard shortcuts (queue-keys.ts). J/K follow the list's disabled
  // state; Enter, R and N go to the panel, whose own guards decide.
  const panelKeys = useRef<PanelKeys | null>(null);
  const focusedId = focused?.itemId ?? null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = queueKeyAction({
        key: e.key,
        code: e.code,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        repeat: e.repeat,
        defaultPrevented: e.defaultPrevented,
        target: e.target instanceof HTMLElement ? e.target : null,
      });
      if (action === null || busy) return;
      if (action === 'next' || action === 'prev') {
        const to = stepFocus(ordered, focusedId, action === 'next' ? 1 : -1);
        if (to === null) return;
        e.preventDefault();
        setFocusId(to);
        requestAnimationFrame(() => paneRef.current?.focus());
        return;
      }
      const act = panelKeys.current?.[action];
      if (!act) return;
      e.preventDefault();
      act();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [ordered, focusedId, busy]);

  if (denied)
    return (
      <p className="text-muted-foreground text-sm">{t('empty.notSorter')}</p>
    );
  if (items === null)
    return failed ? (
      <LoadFailed onRetry={load} />
    ) : (
      <p className="text-muted-foreground text-sm">{t('loading')}</p>
    );

  const pos = queuePosition(ordered, focused?.itemId ?? null);

  return (
    <div className="space-y-3">
      {failed && <LoadFailed onRetry={load} />}
      {done && (
        <p
          role="status"
          className="bg-success-soft text-success flex items-center gap-1.5 rounded-md px-3 py-2 text-sm"
        >
          <CircleCheck aria-hidden className="size-4 shrink-0" />
          {tu(done.key, done.values)}
        </p>
      )}
      {items.length === 0 && !failed ? (
        <p className="text-muted-foreground text-sm">{t('empty.queue')}</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
          <nav aria-label={tu('queue.listLabel')} className="space-y-3">
            {groups.map((g) => {
              const h = dayHeading(g, locale);
              return (
                <div key={g.day} className="space-y-1">
                  <h3 className="text-muted-foreground text-xs font-medium">
                    {tu(h.key, h.values)}
                  </h3>
                  <ul className="space-y-1">
                    {g.items.map((i) => {
                      const on = i.itemId === focused?.itemId;
                      return (
                        <li key={i.itemId}>
                          <button
                            type="button"
                            aria-current={on ? 'true' : undefined}
                            disabled={busy}
                            onClick={() => setFocusId(i.itemId)}
                            className={`w-full rounded-md border p-2 text-start text-sm disabled:cursor-not-allowed disabled:opacity-60 ${FOCUS} ${
                              on
                                ? 'border-primary bg-primary/10'
                                : 'border-input bg-card hover:bg-muted'
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <span className="text-muted-foreground shrink-0 text-xs">
                                {timeText(i.receivedAt, locale)}
                              </span>
                              <span className="truncate">
                                {i.originalName ?? tu('queue.noFile')}
                              </span>
                            </span>
                            <span className="text-muted-foreground block truncate text-xs">
                              {bankName(banks, i.queueBankCode) ??
                                t('noBankQueue')}
                              {i.companyName && ` · ${i.companyName}`}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </nav>
          {focused && pos && (
            <section className="bg-card space-y-3 rounded-lg border p-4 text-sm">
              <h2
                ref={paneRef}
                tabIndex={-1}
                className="text-base font-semibold outline-none"
              >
                {tu('queue.position', pos)}
              </h2>
              <p className="text-muted-foreground hidden text-xs sm:block">
                {tu('queue.keysHint')}
              </p>
              <FocusDetails item={focused} banks={banks} />
              {jevOn !== false && (
                <JevReads
                  key={`jev-${focused.itemId}`}
                  itemId={focused.itemId}
                  banks={banks}
                />
              )}
              <PreviewBeside
                preview={
                  focused.hasFile && (
                    <FilePreview
                      key={focused.itemId}
                      target={{ type: 'intake', id: focused.itemId }}
                      mime={focused.mime}
                      name={focused.originalName}
                      autoLoad
                    />
                  )
                }
              >
                <SortPanel
                  key={focused.itemId}
                  item={focused}
                  banks={banks}
                  onDone={(r) => onDone(focused.itemId, r)}
                  onBusy={setBusy}
                  keysRef={panelKeys}
                />
              </PreviewBeside>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

function FocusDetails({
  item: i,
  banks,
}: {
  item: QueueItem;
  banks: readonly DeskBank[];
}) {
  const t = useTranslations('Desk');
  const tu = useTranslations('DeskFriendly');
  const reason = reasonSentence(i.queueReason);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">
          {bankName(banks, i.queueBankCode) ?? t('noBankQueue')}
        </Badge>
        {i.originalName && (
          <span className="truncate font-medium">{i.originalName}</span>
        )}
      </div>
      {reason && (
        <p className="bg-warning-soft text-warning rounded-md px-3 py-2">
          {tu(reason.key, reason.values)}
        </p>
      )}
      <dl className="text-muted-foreground grid grid-cols-1 gap-x-4 sm:grid-cols-2">
        {i.kind && (
          <Field label={t('fields.kind')} value={t(`kind.${i.kind}`)} />
        )}
        {i.caseRef && <Field label={t('fields.caseRef')} value={i.caseRef} />}
        {i.companyName && (
          <Field label={t('fields.company')} value={i.companyName} />
        )}
        {i.tradeLicence && (
          <Field label={t('fields.licence')} value={i.tradeLicence} />
        )}
        {i.product && <Field label={t('fields.product')} value={i.product} />}
        {i.docKey && (
          <Field label={t('fields.docKey')} value={docTypeLabel(i.docKey)} />
        )}
        {i.note && <Field label={t('fields.note')} value={i.note} />}
      </dl>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-1">
      <dt>{label}:</dt>
      <dd className="text-foreground break-all">{value}</dd>
    </div>
  );
}

type SearchState = 'short' | 'none' | 'found' | 'error' | null;

function SortPanel({
  item,
  banks,
  onDone,
  onBusy,
  keysRef,
}: {
  item: QueueItem;
  banks: readonly DeskBank[];
  onDone: (r: ItemResult) => void;
  onBusy: (busy: boolean) => void;
  keysRef: RefObject<PanelKeys | null>;
}) {
  const t = useTranslations('Desk');
  const tf = useTranslations('DeskForms');
  const tu = useTranslations('DeskFriendly');
  const docTypes = useDocTypes();
  const [busy, setBusy] = useState(false);
  // No kind is chosen for the sorter, whatever the uploader said.
  const [kind, setKind] = useState<ItemKind | null>(null);

  // Case search: results are listed, none is chosen.
  const [q, setQ] = useState('');
  const [searching, setSearching] = useState(false);
  // Only the latest search's reply is shown.
  const [seq] = useState(searchSequence);
  const [searched, setSearched] = useState<SearchState>(null);
  const [results, setResults] = useState<TrayCandidate[]>([]);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const picked = pickedCase(results, pickedId);
  const [confirm, setConfirm] = useState('');
  const [docKey, setDocKey] = useState(item.docKey ?? '');
  const [otherDoc, setOtherDoc] = useState(false);

  // New case.
  const [licence, setLicence] = useState(item.tradeLicence ?? '');
  const [legalName, setLegalName] = useState(item.companyName ?? '');
  const [bankCode, setBankCode] = useState(
    item.bankCode ?? item.queueBankCode ?? ''
  );
  const [product, setProduct] = useState(item.product ?? '');
  const [contact, setContact] = useState<ContactOption | null>(null);

  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');

  const fileKind = kind === 'pending_doc' || kind === 'info' ? kind : null;
  const mismatch =
    picked !== null &&
    item.companyName !== null &&
    picked.company !== '' &&
    !sameCompany(picked.company, item.companyName);
  const fileBlocked = sortFileBlock({
    kindChosen: fileKind !== null,
    found: picked !== null,
    mismatch,
    confirmed: picked !== null && caseNumberTyped(confirm, caseLabel(picked)),
  });
  const newMissing = newCaseMissing({
    legalName,
    licence,
    bankCode,
    product,
    hasContact: contact !== null,
  });
  const rejectBlocked = rejectBlock(reason);
  const quick = quickDocTypes(docTypes, docKey);
  const showDocSelect =
    otherDoc || (docKey !== '' && !quick.some((d) => d.key === docKey));

  const search = async () => {
    const k = classifySearch(q);
    if (k === 'short') {
      setSearched('short');
      return;
    }
    const n = seq.start();
    setSearching(true);
    setSearched(null);
    setConfirm('');
    let found: TrayCandidate[] = [];
    if (k === 'ref') {
      const r = await deskApi.lookup(normaliseCaseRef(q));
      if (!seq.isLatest(n)) return;
      if (!r.ok) {
        setSearching(false);
        setSearched('error');
        return;
      }
      found = r.data ? [lookupToCandidate(r.data)] : [];
    } else {
      const c = await deskApi.companies(q.trim());
      if (!seq.isLatest(n)) return;
      if (!c.ok) {
        setSearching(false);
        setSearched('error');
        return;
      }
      const overviews = await Promise.all(
        c.data.slice(0, MAX_COMPANIES).map(async (co) => {
          const o = await deskApi.companyOverview(co.customerId);
          return o.ok ? overviewToCandidates(co, o.data) : [];
        })
      );
      if (!seq.isLatest(n)) return;
      found = overviews.flat();
    }
    const out = searchOutcome(found);
    setResults(out.results);
    setPickedId(out.pickedId);
    setSearching(false);
    setSearched(found.length === 0 ? 'none' : 'found');
  };

  const run = async (
    op: () => Promise<{ ok: boolean; error?: string; data?: ItemResult }>
  ) => {
    setBusy(true);
    onBusy(true);
    const r = await op();
    setBusy(false);
    onBusy(false);
    if (!r.ok) {
      toast.error(r.error ?? '');
      return;
    }
    onDone(r.data!);
  };

  const id = item.itemId;
  // One disabled state for the File button and the Enter shortcut.
  const fileDisabled = busy || fileBlocked !== null;
  const fileNow = () =>
    picked &&
    fileKind &&
    run(() =>
      deskApi.file(id, {
        caseId: picked.caseId,
        kind: fileKind,
        docKey: docKey.trim() || null,
      })
    );
  const openReject = () => {
    setRejecting(true);
    requestAnimationFrame(() =>
      document.getElementById(`sort-reason-${id}`)?.focus()
    );
  };
  useEffect(() => {
    keysRef.current = {
      // Enter files only where the File button is on screen and enabled.
      file: sortForm(kind) === 'file' && !fileDisabled ? fileNow : null,
      reject: busy ? null : openReject,
      newCase: busy ? null : () => setKind('new_case'),
    };
  });
  useEffect(
    () => () => {
      keysRef.current = null;
    },
    [keysRef]
  );

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <p className="text-sm font-medium" id={`sort-kind-${id}`}>
          {tu('queue.kindLabel')}
        </p>
        <div
          role="radiogroup"
          aria-labelledby={`sort-kind-${id}`}
          className="grid gap-2 sm:grid-cols-3"
        >
          {SORT_KINDS.map((k) => {
            const on = kind === k;
            return (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setKind(on ? null : k)}
                className={`min-h-11 rounded-lg border p-3 text-start transition-colors ${FOCUS} ${
                  on
                    ? 'border-primary bg-primary/10 ring-primary/40 ring-2'
                    : 'border-input bg-card hover:bg-muted'
                }`}
              >
                <span className="block text-sm font-medium">
                  {t(`kind.${k}`)}
                </span>
                <span className="text-muted-foreground mt-0.5 block text-xs">
                  {tu(`kindHelp.${k}`)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {sortForm(kind) === 'file' && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor={`sort-find-${id}`}>
              {tu('queue.search.label')}
            </Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id={`sort-find-${id}`}
                className="min-w-48 flex-1"
                value={q}
                maxLength={100}
                autoComplete="off"
                placeholder={tu('queue.search.placeholder')}
                onChange={(e) => {
                  setQ(e.target.value);
                  setSearched(null);
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  if (enterStartsSearch(e.key, searching)) void search();
                }}
              />
              <Button
                type="button"
                variant="outline"
                disabled={searching}
                onClick={() => void search()}
              >
                <Search aria-hidden className="size-4" />
                {searching
                  ? tu('queue.search.searching')
                  : tu('queue.search.button')}
              </Button>
            </div>
            <p role="status" className="text-muted-foreground min-h-4 text-xs">
              {searched === null && tu('queue.search.hint')}
              {searched === 'short' && tu('queue.search.short')}
              {searched === 'none' && tu('queue.search.none')}
              {searched === 'found' &&
                tu('queue.search.found', { count: results.length })}
              {searched === 'error' && tu('queue.search.error')}
            </p>
          </div>

          {results.length > 0 && (
            <div
              role="radiogroup"
              aria-label={tu('queue.search.resultsLabel')}
              className="space-y-1.5"
            >
              {results.map((c) => {
                const on = c.caseId === pickedId;
                return (
                  <button
                    key={c.caseId}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => {
                      setPickedId(on ? null : c.caseId);
                      setConfirm('');
                    }}
                    className={`w-full rounded-md border p-2 text-start ${FOCUS} ${
                      on
                        ? 'border-primary bg-primary/10 ring-primary/40 ring-2'
                        : 'border-input bg-card hover:bg-muted'
                    }`}
                  >
                    <span className="block font-mono font-semibold">
                      {caseLabel(c)}
                    </span>
                    <span className="text-muted-foreground block text-xs">
                      {tf('lookup.customer')}: {c.company || '—'} ·{' '}
                      {tf('lookup.bank')}: {bankName(banks, c.bankCode) ?? '—'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {picked && mismatch && (
            <div className="bg-warning-soft space-y-1.5 rounded-md p-3 text-sm">
              <p className="text-warning">
                {t('sort.mismatch', {
                  item: item.companyName ?? '',
                  found: picked.company,
                  number: caseLabel(picked),
                })}
              </p>
              <Input
                value={confirm}
                autoComplete="off"
                placeholder={caseLabel(picked)}
                aria-label={t('sort.confirmLabel', {
                  number: caseLabel(picked),
                })}
                onChange={(e) => setConfirm(e.target.value)}
              />
            </div>
          )}

          <div className="space-y-1.5">
            <p className="text-sm font-medium">{tu('doc.label')}</p>
            <div className="flex flex-wrap gap-2">
              {quick.map((d) => {
                const on = docKey === d.key;
                return (
                  <Chip
                    key={d.key}
                    on={on}
                    onClick={() => {
                      setOtherDoc(false);
                      setDocKey(on ? '' : d.key);
                    }}
                  >
                    {d.label}
                  </Chip>
                );
              })}
              <Chip on={showDocSelect} onClick={() => setOtherDoc((o) => !o)}>
                {tu('doc.other')}
              </Chip>
            </div>
            {showDocSelect && (
              <div className="space-y-1.5 pt-1">
                <Label htmlFor={`sort-doc-${id}`}>{tu('doc.otherLabel')}</Label>
                <DeskSelect
                  id={`sort-doc-${id}`}
                  value={docKey}
                  onChange={setDocKey}
                  noneLabel={tf('docType.none')}
                  placeholder={tf('docType.placeholder')}
                  options={docTypeOptions(docTypes, docKey)}
                />
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              disabled={fileDisabled}
              aria-describedby={fileBlocked ? `sort-file-why-${id}` : undefined}
              onClick={fileNow}
            >
              {t('sort.fileTo', { number: picked ? caseLabel(picked) : '' })}
            </Button>
            {fileBlocked && (
              <DisabledHint id={`sort-file-why-${id}`}>
                {tf(`why.sort.${fileBlocked}`)}
              </DisabledHint>
            )}
          </div>
        </div>
      )}

      {sortForm(kind) === 'new' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>{t('fields.company')}</Label>
            <Input
              value={legalName}
              onChange={(e) => setLegalName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{t('fields.licence')}</Label>
            <Input
              value={licence}
              onChange={(e) => setLicence(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{t('fields.bank')}</Label>
            <DeskSelect
              value={bankCode}
              onChange={setBankCode}
              noneLabel={t('fields.bankNone')}
              placeholder={t('fields.bankNone')}
              options={banks.map((b) => ({
                value: b.bankCode,
                label: `${b.bankName}${b.shortCode ? ` (${b.shortCode})` : ''}`,
              }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{t('fields.product')}</Label>
            <Input
              value={product}
              onChange={(e) => setProduct(e.target.value)}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>{t('fields.contact')}</Label>
            <ContactPicker
              selected={contact}
              onChange={setContact}
              placeholder={t('fields.contactPlaceholder')}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
            <Button
              disabled={busy || newMissing.length > 0}
              aria-describedby={
                newMissing.length > 0 ? `sort-new-why-${id}` : undefined
              }
              onClick={() =>
                contact &&
                run(() =>
                  deskApi.newCase(id, {
                    tradeLicence: licence.trim(),
                    legalName: legalName.trim(),
                    bankCode,
                    product: product.trim(),
                    contactId: contact.id,
                  })
                )
              }
            >
              {t('sort.openCase')}
            </Button>
            {newMissing.length > 0 && (
              <DisabledHint id={`sort-new-why-${id}`}>
                {tf('why.newCase.missing', {
                  fields: newMissing
                    .map((f) => tf(`why.newCase.fields.${f}`))
                    .join(', '),
                })}
              </DisabledHint>
            )}
          </div>
        </div>
      )}

      <div className="space-y-2 border-t pt-3">
        {!rejecting ? (
          <Button size="sm" variant="outline" onClick={openReject}>
            {tu('queue.reject.open')}
          </Button>
        ) : (
          <>
            <p className="text-sm font-medium">{tu('queue.reject.quick')}</p>
            <div className="flex flex-wrap gap-2">
              {REJECT_QUICK.map((k) => {
                const label = tu(`queue.reject.${k}`);
                return (
                  <Chip
                    key={k}
                    on={k !== 'other' && reason === label}
                    onClick={() => setReason(quickRejectText(k, label))}
                  >
                    {label}
                  </Chip>
                );
              })}
            </div>
            <Label htmlFor={`sort-reason-${id}`}>
              {tu('queue.reject.reasonLabel')}
            </Label>
            <Textarea
              id={`sort-reason-${id}`}
              rows={2}
              value={reason}
              placeholder={t('sort.reasonPlaceholder')}
              onChange={(e) => setReason(e.target.value)}
            />
            {rejectBlocked && (
              <DisabledHint id={`sort-reject-why-${id}`}>
                {tf('why.reject.reason')}
              </DisabledHint>
            )}
            <Button
              variant="destructive"
              disabled={busy || rejectBlocked !== null}
              aria-describedby={
                rejectBlocked ? `sort-reject-why-${id}` : undefined
              }
              onClick={() => run(() => deskApi.reject(id, reason.trim()))}
            >
              {t('sort.reject')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function Chip({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`min-h-11 rounded-full border px-3 text-sm sm:min-h-8 ${FOCUS} ${
        on
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-input bg-card hover:bg-muted'
      }`}
    >
      {children}
    </button>
  );
}
