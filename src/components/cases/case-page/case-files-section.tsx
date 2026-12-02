'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
} from 'lucide-react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  CASE_FILE_ACCEPT,
  buildCaseFilesView,
  buildErrorKey,
  buildState,
  caseFileErrorKey,
  checkFailureKey,
  filedElsewhere,
  filedToastKey,
  formatFileSize,
  isAttachableDocument,
  parseCaseBuild,
  parseCaseFiles,
  parseDownloadUrl,
  reuseBody,
  reuseFailures,
  shortHash,
  uploadProblem,
  validExpiry,
  type CaseBuildView,
  type CaseFileChip,
  type CaseFileDocRow,
  type CaseFileSpecView,
  type CaseFileView,
} from '@/lib/case-files/view';
import {
  parseDocumentsResponse,
  type CustomerDocumentView,
} from '@/lib/customer-docs/view';
import {
  parseRescansBody,
  rescansFor,
  type FileRescan,
} from '@/lib/desk/rescans';
import { cn } from '@/lib/utils';

import { sendCaseRequest } from './case-dialogs';
import { TabStatus, useCaseResource, useWhen } from './tab-kit';
import { RescanHints } from './rescan-hints';

const CHIP_TONE: Record<CaseFileChip, string> = {
  missing: 'bg-muted text-muted-foreground',
  checking: 'bg-info-soft text-info',
  passed: 'bg-success-soft text-success',
  failed: 'bg-destructive-soft text-destructive',
};

type Reply = { status: number; ok: boolean; json: unknown };

/** POST multipart; the same shape `sendCaseRequest` answers. */
async function sendForm(url: string, form: FormData): Promise<Reply> {
  try {
    const res = await fetch(url, { method: 'POST', body: form });
    return {
      status: res.status,
      ok: res.ok,
      json: await res.json().catch(() => null),
    };
  } catch {
    return { status: 0, ok: false, json: null };
  }
}

const codeOf = (json: unknown) => (json as { code?: unknown } | null)?.code;

/**
 * The case's document files (migration 181) under the checklist: one row
 * per spec document, the unclassified files, and attach / upload /
 * classify. The server decides who may act; a closed case is read-only.
 */
export function CaseFilesSection({
  caseId,
  contactId,
  closed,
  labelOf,
  onChanged,
}: {
  caseId: string;
  contactId: string | null;
  closed: boolean;
  labelOf: (docKey: string) => string;
  onChanged: () => void;
}) {
  const t = useTranslations('CaseFiles');
  const { data, failed, reload } = useCaseResource(
    `/api/cases/${encodeURIComponent(caseId)}/files`,
    parseCaseFiles
  );
  const view = useMemo(() => (data ? buildCaseFilesView(data) : null), [data]);
  const {
    data: buildData,
    failed: buildFailed,
    reload: reloadBuild,
  } = useCaseResource(`/api/cases/${encodeURIComponent(caseId)}/build`, parseCaseBuild);
  const build = buildData?.build ?? null;
  // Jev's re-scan hints (386); advice only, and nothing when they cannot
  // be read (Jev off for the bank, 386 not applied, no right to read).
  const { data: rescans, reload: reloadRescans } = useCaseResource(
    `/api/desk/cases/${encodeURIComponent(caseId)}/rescans`,
    parseRescansBody
  );
  const [dialog, setDialog] = useState<{
    kind: 'attach' | 'upload';
    spec: CaseFileSpecView;
  } | null>(null);

  /** Toasts a refusal; on success refetches and tells the page. */
  const settle = (r: Reply, success: string | null): boolean => {
    if (!r.ok) {
      toast.error(t(caseFileErrorKey(r.status, codeOf(r.json))));
      return false;
    }
    if (success) toast.success(success);
    void reload();
    onChanged();
    return true;
  };

  if (!view)
    return (
      <section className="bg-card rounded-lg border p-3">
        <TabStatus
          failed={failed}
          loading={t('loading')}
          error={t('loadFailed')}
          onRetry={() => void reload()}
        />
      </section>
    );

  const canAct = !closed;

  return (
    <section className="bg-card space-y-3 rounded-lg border p-3">
      <div className="space-y-0.5">
        <h2 className="text-sm font-semibold">{t('title')}</h2>
        <p className="text-muted-foreground text-xs">
          {closed ? t('closedReadOnly') : t('hint')}
        </p>
      </div>

      {view.ready && (
        <div
          role="status"
          className="bg-success-soft text-success flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium"
        >
          <CheckCircle2 className="size-4 shrink-0" />
          {t('ready')}
        </div>
      )}

      {/* Not read yet, or the last read failed: not the same as "none". */}
      {(buildFailed || (view.ready && !buildData)) && (
        <div className="bg-card-2 rounded-md border">
          <TabStatus
            failed={buildFailed}
            loading={t('loading')}
            error={t('buildLoadFailed')}
            onRetry={() => void reloadBuild()}
          />
        </div>
      )}
      {!buildFailed && buildData && (view.ready || build) && (
        <BuildCard
          caseId={caseId}
          ready={view.ready}
          closed={closed}
          build={build}
          labelOf={labelOf}
          afterBuild={() => {
            void reloadBuild();
            void reload();
            onChanged();
          }}
        />
      )}

      {view.rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('noSpec')}</p>
      ) : (
        <ul className="divide-y">
          {view.rows.map((row) => (
            <DocRow
              key={row.spec.docKey}
              row={row}
              label={labelOf(row.spec.docKey)}
              canAct={canAct}
              caseId={caseId}
              rescans={rescans ?? []}
              onRescanAnswered={() => void reloadRescans()}
              settle={settle}
              onAttach={() => setDialog({ kind: 'attach', spec: row.spec })}
              onUpload={() => setDialog({ kind: 'upload', spec: row.spec })}
            />
          ))}
        </ul>
      )}

      {view.unclassified.length > 0 && (
        <Unclassified
          caseId={caseId}
          files={view.unclassified}
          specs={view.rows.map((r) => r.spec)}
          labelOf={labelOf}
          canAct={canAct}
          settle={settle}
        />
      )}

      {dialog?.kind === 'attach' && (
        <AttachDialog
          caseId={caseId}
          contactId={contactId}
          spec={dialog.spec}
          label={labelOf(dialog.spec.docKey)}
          labelOf={labelOf}
          onClose={() => setDialog(null)}
          settle={settle}
        />
      )}
      {dialog?.kind === 'upload' && (
        <UploadDialog
          caseId={caseId}
          spec={dialog.spec}
          label={labelOf(dialog.spec.docKey)}
          labelOf={labelOf}
          onClose={() => setDialog(null)}
          settle={settle}
        />
      )}
    </section>
  );
}

function DocRow({
  row,
  label,
  canAct,
  caseId,
  rescans,
  onRescanAnswered,
  settle,
  onAttach,
  onUpload,
}: {
  row: CaseFileDocRow;
  label: string;
  canAct: boolean;
  caseId: string;
  rescans: FileRescan[];
  onRescanAnswered: () => void;
  settle: (r: Reply, success: string | null) => boolean;
  onAttach: () => void;
  onUpload: () => void;
}) {
  const t = useTranslations('CaseFiles');
  const [open, setOpen] = useState(false);
  const [reuse, setReuse] = useState<CaseFileView | null>(null);
  const { current, history } = row;
  const versions = history.length + (current ? 1 : 0);
  const docFiles = current ? [current, ...history] : history;
  const hints = rescansFor(rescans, docFiles.map((f) => f.id));

  return (
    <li className="space-y-1.5 py-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium break-words">{label}</span>
            <Badge variant="outline">
              {row.spec.required ? t('required') : t('optional')}
            </Badge>
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-xs font-medium',
                CHIP_TONE[row.chip]
              )}
            >
              {t(`chip.${row.chip}`)}
            </span>
          </div>
          {current && (
            <p className="text-muted-foreground text-xs break-all">
              {[
                current.renamedName ?? current.originalName ?? t('unnamed'),
                current.pages !== null
                  ? t('pages', { count: current.pages })
                  : null,
                formatFileSize(current.sizeBytes),
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
          <RescanHints
            caseId={caseId}
            hints={hints}
            files={docFiles}
            canAnswer={canAct}
            onAnswered={onRescanAnswered}
          />
          {row.failures.length > 0 && (
            <ul className="text-destructive space-y-0.5 text-xs">
              {row.failures.map((c, i) => (
                <li key={`${c.name}:${i}`}>{t(checkFailureKey(c))}</li>
              ))}
            </ul>
          )}
          {versions > 0 && (
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs"
              aria-expanded={open}
              disabled={history.length === 0}
              onClick={() => setOpen((o) => !o)}
            >
              {history.length > 0 &&
                (open ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5 rtl:rotate-180" />
                ))}
              {t('versions', { count: versions })}
            </button>
          )}
        </div>
        {(canAct || current) && (
          <div className="flex flex-wrap gap-1.5">
            {current && (
              <DownloadButton
                url={`/api/cases/${encodeURIComponent(caseId)}/files/${encodeURIComponent(current.id)}/download`}
              />
            )}
            {canAct && (
              <>
                <Button size="sm" variant="ghost" onClick={onAttach}>
                  {t('attach')}
                </Button>
                <Button size="sm" variant="ghost" onClick={onUpload}>
                  {t('upload')}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {open && history.length > 0 && (
        <ul className="bg-card-2 space-y-1 rounded-md border p-2">
          {history.map((f) => (
            <HistoryLine
              key={f.id}
              file={f}
              onReuse={canAct && reuseBody(f) ? () => setReuse(f) : null}
            />
          ))}
        </ul>
      )}
      {reuse && (
        <ReuseDialog
          caseId={caseId}
          file={reuse}
          label={label}
          onClose={() => setReuse(null)}
          settle={settle}
        />
      )}
    </li>
  );
}

/**
 * GET a download answer and open its URL in a new tab. The URL shows the
 * file (it is no attachment), so it needs a tab of its own, and Safari
 * blocks, silently, a tab opened after an await: it is opened on the
 * click, then sent to the URL, or closed when there is none.
 */
export async function openDownload(url: string, t: (key: string) => string) {
  const tab = window.open('about:blank', '_blank');
  if (!tab) {
    toast.error(t('downloadBlocked'));
    return;
  }
  // By hand: with the 'noopener' feature window.open answers null.
  tab.opener = null;
  let status = 0;
  let json: unknown = null;
  try {
    const res = await fetch(url, { cache: 'no-store' });
    status = res.status;
    json = await res.json().catch(() => null);
  } catch {
    // status 0: shown as the generic refusal
  }
  const target = status >= 200 && status < 300 ? parseDownloadUrl(json) : null;
  if (!target) {
    tab.close();
    toast.error(t(buildErrorKey(status, codeOf(json))));
    return;
  }
  tab.location.replace(target);
}

function DownloadButton({
  url,
  label,
  variant = 'ghost',
}: {
  url: string;
  label?: string;
  variant?: 'ghost' | 'outline';
}) {
  const t = useTranslations('CaseFiles');
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      variant={variant}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await openDownload(url, t);
        setBusy(false);
      }}
    >
      {busy ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <Download className="size-4" />
      )}
      {label ?? t('download')}
    </Button>
  );
}

function BuildCard({
  caseId,
  ready,
  closed,
  build,
  labelOf,
  afterBuild,
}: {
  caseId: string;
  ready: boolean;
  closed: boolean;
  build: CaseBuildView | null;
  labelOf: (docKey: string) => string;
  afterBuild: () => void;
}) {
  const t = useTranslations('CaseFiles');
  const when = useWhen();
  const [busy, setBusy] = useState(false);
  const state = buildState(ready, build);

  const assemble = async () => {
    setBusy(true);
    const r = await sendCaseRequest(`/api/cases/${encodeURIComponent(caseId)}/build`, 'POST');
    setBusy(false);
    if (!r.ok) {
      toast.error(
        t(buildErrorKey(r.status, codeOf(r.json)), {
          document: String(
            (r.json as { document?: unknown } | null)?.document ?? ''
          ),
        })
      );
      return;
    }
    toast.success(t('buildDone'));
    afterBuild();
  };

  return (
    <div className="bg-card-2 space-y-2 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 flex-1 text-sm font-semibold">
          {t('buildTitle')}
        </h3>
        {build && state === 'current' && (
          <DownloadButton
            variant="outline"
            url={`/api/cases/${encodeURIComponent(caseId)}/build/download`}
            label={t('buildDownload')}
          />
        )}
        {!closed && ready && (
          <Button size="sm" disabled={busy} onClick={() => void assemble()}>
            {busy && <Loader2 className="size-4 animate-spin" />}
            {t('assemble')}
          </Button>
        )}
      </div>
      {!build ? (
        <p className="text-muted-foreground text-xs">{t('buildNone')}</p>
      ) : (
        <>
          {state === 'stale' && (
            <p
              role="status"
              className="bg-warning-soft text-warning rounded-md px-2 py-1 text-xs font-medium"
            >
              {t('buildStale')}
            </p>
          )}
          <p className="text-muted-foreground text-xs">
            {[
              t('version', { n: build.version }),
              build.merged ? t('buildMerged') : t('buildIndex'),
              when(build.builtAt),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <ol className="list-decimal space-y-1 ps-5 text-xs">
            {build.manifest.map((m) => (
              <li key={`${m.position}:${m.fileId}`}>
                <span className="font-medium">{labelOf(m.docKey)}</span>
                <span className="text-muted-foreground break-all">
                  {' · '}
                  {[
                    m.renamedName ?? t('unnamed'),
                    m.pages !== null ? t('pages', { count: m.pages }) : null,
                    m.sha256 ? shortHash(m.sha256) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}

function HistoryLine({
  file,
  onReuse,
}: {
  file: CaseFileView;
  onReuse: (() => void) | null;
}) {
  const t = useTranslations('CaseFiles');
  const when = useWhen();
  return (
    <li className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs break-all">
      <span className="min-w-0 flex-1">
        {[
          file.version !== null ? t('version', { n: file.version }) : null,
          file.renamedName ?? file.originalName ?? t('unnamed'),
          t(`status.${file.status}`),
          formatFileSize(file.sizeBytes),
          when(file.registeredAt),
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
      {onReuse && (
        <Button size="sm" variant="ghost" onClick={onReuse}>
          {t('useAgain')}
        </Button>
      )}
    </li>
  );
}

/** Confirms bringing a replaced version back as the newest one (270). */
function ReuseDialog({
  caseId,
  file,
  label,
  onClose,
  settle,
}: {
  caseId: string;
  file: CaseFileView;
  label: string;
  onClose: () => void;
  settle: (r: Reply, success: string | null) => boolean;
}) {
  const t = useTranslations('CaseFiles');
  const [busy, setBusy] = useState(false);
  const [failing, setFailing] = useState<string[]>([]);

  const submit = async () => {
    const body = reuseBody(file);
    if (!body) return;
    setBusy(true);
    const r = await sendCaseRequest(
      `/api/cases/${encodeURIComponent(caseId)}/files/${encodeURIComponent(file.id)}/classify`,
      'POST',
      body
    );
    setBusy(false);
    const failures = reuseFailures(r.status, r.json);
    setFailing(failures);
    if (failures.length) return;
    const result = (r.json as { result?: { status?: unknown } } | null)?.result;
    const failed = r.ok && result?.status === 'failed';
    if (failed) toast.error(t('checkedFailed', { label }));
    if (settle(r, failed ? null : t('usedAgain', { label }))) onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('useAgainTitle', { label })}</DialogTitle>
          <DialogDescription>
            {t('useAgainBody', {
              name: file.renamedName ?? file.originalName ?? t('unnamed'),
            })}
          </DialogDescription>
        </DialogHeader>
        <WouldFailAlert failing={failing} />
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            {busy && <Loader2 className="size-4 animate-spin" />}
            {t('useAgain')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Unclassified({
  caseId,
  files,
  specs,
  labelOf,
  canAct,
  settle,
}: {
  caseId: string;
  files: CaseFileView[];
  specs: CaseFileSpecView[];
  labelOf: (docKey: string) => string;
  canAct: boolean;
  settle: (r: Reply, success: string | null) => boolean;
}) {
  const t = useTranslations('CaseFiles');
  const when = useWhen();
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [expiry, setExpiry] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const classify = async (file: CaseFileView) => {
    const docKey = picked[file.id];
    const expiresOn = expiry[file.id] ?? '';
    if (!docKey) return;
    if (!validExpiry(expiresOn)) return toast.error(t('expiryInvalid'));
    setBusy(file.id);
    const r = await sendCaseRequest(
      `/api/cases/${encodeURIComponent(caseId)}/files/${encodeURIComponent(file.id)}/classify`,
      'POST',
      { docKey, ...(expiresOn ? { expiresOn } : {}) }
    );
    setBusy(null);
    const result = (r.json as { result?: { status?: unknown } } | null)?.result;
    if (r.ok && result?.status === 'failed') {
      toast.error(t('checkedFailed', { label: labelOf(docKey) }));
      settle(r, null);
      return;
    }
    settle(r, t('checkedPassed', { label: labelOf(docKey) }));
  };

  return (
    <div className="space-y-2">
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold">{t('unclassifiedTitle')}</h3>
        <p className="text-muted-foreground text-xs">{t('unclassifiedHint')}</p>
      </div>
      <ul className="space-y-2">
        {files.map((f) => {
          const docKey = picked[f.id] ?? '';
          const spec = specs.find((s) => s.docKey === docKey);
          return (
            <li
              key={f.id}
              className="bg-card-2 flex flex-col gap-2 rounded-md border p-2 sm:flex-row sm:items-center"
            >
              <div className="min-w-0 flex-1">
                <p className="text-sm break-all">
                  {f.originalName ?? t('unnamed')}
                </p>
                <p className="text-muted-foreground text-xs">
                  {[formatFileSize(f.sizeBytes), when(f.registeredAt)]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
              {canAct && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Select
                    value={docKey}
                    onValueChange={(v) =>
                      setPicked((p) => ({ ...p, [f.id]: String(v ?? '') }))
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-44"
                      aria-label={t('pickDoc')}
                    >
                      <SelectValue>
                        {docKey ? labelOf(docKey) : t('pickDoc')}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {specs.map((s) => (
                        <SelectItem key={s.docKey} value={s.docKey}>
                          {labelOf(s.docKey)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {spec?.minValidDays != null && (
                    <Input
                      type="date"
                      className="h-8 w-40"
                      aria-label={t('expiresOn')}
                      value={expiry[f.id] ?? ''}
                      onChange={(e) =>
                        setExpiry((x) => ({ ...x, [f.id]: e.target.value }))
                      }
                    />
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!docKey || busy !== null}
                    onClick={() => void classify(f)}
                  >
                    {busy === f.id && (
                      <Loader2 className="size-4 animate-spin" />
                    )}
                    {docKey
                      ? t('checkAs', { label: labelOf(docKey) })
                      : t('checkAsEmpty')}
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The optional expiry field, shown for a document the expiry check needs. */
function ExpiryField({
  id,
  spec,
  value,
  onChange,
}: {
  id: string;
  spec: CaseFileSpecView;
  value: string;
  onChange: (v: string) => void;
}) {
  const t = useTranslations('CaseFiles');
  if (spec.minValidDays === null) return null;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t('expiresOn')}</Label>
      <Input
        id={id}
        type="date"
        value={value}
        aria-invalid={!validExpiry(value)}
        onChange={(e) => onChange(e.target.value)}
      />
      <p className="text-muted-foreground text-xs">
        {t('expiryHint', { days: spec.minValidDays })}
      </p>
    </div>
  );
}

/** Says which document a refused file is filed as; the button then moves it. */
function FiledAsAlert({ type }: { type: string | null }) {
  const t = useTranslations('CaseFiles');
  if (type === null) return null;
  return (
    <p
      role="alert"
      className="bg-warning-soft text-warning rounded-md px-3 py-2 text-start text-sm"
    >
      {t('filedAs', { type })}
    </p>
  );
}

/** Says which checks an earlier version would fail, so it was not used. */
function WouldFailAlert({ failing }: { failing: string[] }) {
  const t = useTranslations('CaseFiles');
  if (failing.length === 0) return null;
  return (
    <div
      role="alert"
      className="bg-destructive-soft text-destructive rounded-md px-3 py-2 text-start text-sm"
    >
      <p>{t('reuseWouldFail')}</p>
      <ul className="list-disc ps-5">
        {failing.map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
    </div>
  );
}

function AttachDialog({
  caseId,
  contactId,
  spec,
  label,
  labelOf,
  onClose,
  settle,
}: {
  caseId: string;
  contactId: string | null;
  spec: CaseFileSpecView;
  label: string;
  labelOf: (docKey: string) => string;
  onClose: () => void;
  settle: (r: Reply, success: string | null) => boolean;
}) {
  const t = useTranslations('CaseFiles');
  const when = useWhen();
  const [docs, setDocs] = useState<CustomerDocumentView[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [expiresOn, setExpiresOn] = useState('');
  const [busy, setBusy] = useState(false);
  // Set by a refusal: the next submit moves the file from this document.
  const [filedAs, setFiledAs] = useState<string | null>(null);
  const [failing, setFailing] = useState<string[]>([]);

  useEffect(() => {
    if (!contactId) return;
    let live = true;
    void fetch(`/api/contacts/${encodeURIComponent(contactId)}/documents`, {
      cache: 'no-store',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!live) return;
        const parsed = parseDocumentsResponse(json);
        if (!parsed) return setLoadFailed(true);
        setDocs(parsed.documents.filter(isAttachableDocument));
      })
      .catch(() => live && setLoadFailed(true));
    return () => {
      live = false;
    };
  }, [contactId]);

  const submit = async () => {
    if (!picked || !validExpiry(expiresOn)) return;
    setBusy(true);
    const r = await sendCaseRequest(
      `/api/cases/${encodeURIComponent(caseId)}/files/attach`,
      'POST',
      {
        customerDocumentId: picked,
        docKey: spec.docKey,
        ...(expiresOn ? { expiresOn } : {}),
        ...(filedAs ? { moveFrom: filedAs } : {}),
      }
    );
    setBusy(false);
    const elsewhere = filedElsewhere(r.status, r.json);
    setFiledAs(elsewhere);
    const failures = reuseFailures(r.status, r.json);
    setFailing(failures);
    if (elsewhere || failures.length) return;
    const notFiled = r.ok ? filedToastKey(r.json) : null;
    if (notFiled) toast.error(t(notFiled, { label }));
    if (settle(r, notFiled ? null : t('attached', { label }))) onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('attachTitle', { label })}</DialogTitle>
          <DialogDescription>{t('attachBody')}</DialogDescription>
        </DialogHeader>
        {!contactId ? (
          <p className="text-muted-foreground text-sm">
            {t('errors.NO_CONTACT')}
          </p>
        ) : loadFailed ? (
          <p className="text-muted-foreground text-sm">
            {t('attachLoadFailed')}
          </p>
        ) : !docs ? (
          <p className="text-muted-foreground text-sm" aria-busy="true">
            {t('attachLoading')}
          </p>
        ) : docs.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('attachEmpty')}</p>
        ) : (
          <ul
            role="radiogroup"
            aria-label={t('attachTitle', { label })}
            className="max-h-72 space-y-1 overflow-y-auto"
          >
            {docs.map((d) => (
              <li key={d.id}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={picked === d.id}
                  disabled={busy}
                  onClick={() => {
                    setPicked(d.id);
                    setFiledAs(null);
                    setFailing([]);
                  }}
                  className={cn(
                    'bg-card-2 hover:bg-muted w-full rounded-md border px-3 py-2 text-start',
                    picked === d.id && 'border-primary ring-primary/30 ring-2'
                  )}
                >
                  <span className="block text-sm break-all">
                    {d.name ?? t('unnamed')}
                  </span>
                  <span className="text-muted-foreground block text-xs">
                    {[formatFileSize(d.sizeBytes), when(d.receivedAt)]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <ExpiryField
          id="case-file-attach-expiry"
          spec={spec}
          value={expiresOn}
          onChange={setExpiresOn}
        />
        <FiledAsAlert type={filedAs && labelOf(filedAs)} />
        <WouldFailAlert failing={failing} />
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            disabled={!picked || busy || !validExpiry(expiresOn)}
            onClick={() => void submit()}
          >
            {busy && <Loader2 className="size-4 animate-spin" />}
            {filedAs ? t('moveConfirm') : t('attachConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function UploadDialog({
  caseId,
  spec,
  label,
  labelOf,
  onClose,
  settle,
}: {
  caseId: string;
  spec: CaseFileSpecView;
  label: string;
  labelOf: (docKey: string) => string;
  onClose: () => void;
  settle: (r: Reply, success: string | null) => boolean;
}) {
  const t = useTranslations('CaseFiles');
  const [file, setFile] = useState<File | null>(null);
  const [expiresOn, setExpiresOn] = useState('');
  const [busy, setBusy] = useState(false);
  // Set by a refusal: the next submit moves the file from this document.
  const [filedAs, setFiledAs] = useState<string | null>(null);
  const [failing, setFailing] = useState<string[]>([]);
  const problem = file ? uploadProblem(file) : null;

  const submit = async () => {
    if (!file || problem || !validExpiry(expiresOn)) return;
    const form = new FormData();
    form.append('file', file);
    form.append('docKey', spec.docKey);
    if (expiresOn) form.append('expiresOn', expiresOn);
    if (filedAs) form.append('moveFrom', filedAs);
    setBusy(true);
    const r = await sendForm(`/api/cases/${encodeURIComponent(caseId)}/files`, form);
    setBusy(false);
    const elsewhere = filedElsewhere(r.status, r.json);
    setFiledAs(elsewhere);
    const failures = reuseFailures(r.status, r.json);
    setFailing(failures);
    if (elsewhere || failures.length) return;
    const notFiled = r.ok ? filedToastKey(r.json) : null;
    if (notFiled) toast.error(t(notFiled, { label }));
    if (settle(r, notFiled ? null : t('uploaded', { label }))) onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('uploadTitle', { label })}</DialogTitle>
          <DialogDescription>{t('uploadBody')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="case-file-upload">{t('pickFile')}</Label>
          <Input
            id="case-file-upload"
            type="file"
            accept={CASE_FILE_ACCEPT}
            disabled={busy}
            aria-invalid={problem !== null}
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setFiledAs(null);
              setFailing([]);
            }}
          />
          {problem && (
            <p role="alert" className="text-destructive text-xs">
              {problem === 'size' ? t('uploadTooLarge') : t('uploadWrongType')}
            </p>
          )}
        </div>
        <ExpiryField
          id="case-file-upload-expiry"
          spec={spec}
          value={expiresOn}
          onChange={setExpiresOn}
        />
        <FiledAsAlert type={filedAs && labelOf(filedAs)} />
        <WouldFailAlert failing={failing} />
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            disabled={
              !file || problem !== null || busy || !validExpiry(expiresOn)
            }
            onClick={() => void submit()}
          >
            {busy && <Loader2 className="size-4 animate-spin" />}
            {filedAs ? t('moveConfirm') : t('uploadConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
