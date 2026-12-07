'use client';

// Import a customer's WhatsApp history from a phone backup (migration
// 400): POST …/imports for signed upload slots, upload each file to the
// private staging bucket (resumable TUS from 6 MiB up, authorised by the
// slot's signed token: lib/wa-history/upload.ts), then POST …/start with
// the key. The key lives
// only in this component's state: never logged, never stored, cleared on
// submit, on close and on unmount.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, ShieldAlert } from 'lucide-react';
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
import { publicSupabaseUrl } from '@/lib/supabase/urls';
import {
  WA_HISTORY_LIMITS,
  WA_HISTORY_SOURCES,
  formatBytes,
  importRequestFiles,
  keyMode,
  routeErrorKey,
  slotsFor,
  startRequestBody,
  uploadPercent,
  validateImportForm,
  waHistoryUrls,
  type ImportFormProblem,
  type WaHistoryFileSlot,
  type WaHistorySourceUi,
} from '@/lib/wa-history/ui';
import {
  createImportSession,
  START_TIMEOUT_MS,
  type ImportPhase,
  type PendingImport,
} from '@/lib/wa-history/import-session';
import {
  resumableUpload,
  shouldUploadResumably,
  signedUpload,
  signedUploadUrl,
  tusEndpoint,
  xhrSend,
} from '@/lib/wa-history/upload';

type Files = Record<WaHistoryFileSlot, File | null>;
const NO_FILES: Files = {
  backup: null,
  key_file: null,
  wa_db: null,
  media: null,
};

interface Upload {
  path: string;
  token: string;
}

/** One token request may take this long before it counts as failed. */
const UPLOAD_TOKEN_TIMEOUT_MS = 30_000;

/**
 * A new upload token for one part of a queued import, for an upload that
 * outlives the first one (lib/wa-history/upload.ts); each call is also the
 * import's heartbeat (migration 405). Any failure rejects, a stalled
 * request after UPLOAD_TOKEN_TIMEOUT_MS: the upload then goes on, or
 * fails, as it would have without a renewal.
 */
/**
 * `signal`, also aborted after `ms`. `AbortSignal.any` is newer than the
 * browsers Next supports (Safari 17.4, Firefox 124), and without it every
 * renewal would throw and fail quietly, so combine the two by hand there.
 */
function withTimeout(signal: AbortSignal, ms: number): AbortSignal {
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const stop = () => {
    clearTimeout(timer);
    ctrl.abort();
  };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  return ctrl.signal;
}

async function requestUploadToken(
  contactId: string,
  importId: string,
  part: WaHistoryFileSlot,
  signal: AbortSignal
): Promise<string> {
  const res = await fetch(waHistoryUrls.uploadToken(contactId, importId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ part }),
    signal: withTimeout(signal, UPLOAD_TOKEN_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as {
    token?: unknown;
  } | null;
  if (!res.ok || typeof body?.token !== 'string' || !body.token)
    throw new Error(`upload token: ${res.status}`);
  return body.token;
}

/**
 * Cancel an import created but not started (fire and forget: the dialog
 * may be gone; `keepalive` lets it outlive the page). A failure leaves it
 * for the stale sweep. The session decides when, and that it is once.
 */
function requestCancel(p: PendingImport) {
  void fetch(waHistoryUrls.cancel(p.contactId, p.importId), {
    method: 'POST',
    keepalive: true,
  }).catch(() => undefined);
}

const STAGING_BUCKET = 'wa-history-staging';

const nativeField =
  'border-input bg-card dark:bg-input/30 h-8 w-full rounded-lg border px-2 text-sm';

export function ImportDialog({
  contactId,
  onClose,
  onStarted,
}: {
  contactId: string;
  onClose: () => void;
  onStarted: () => void;
}) {
  const t = useTranslations('WaHistory.importDialog');
  const te = useTranslations('WaHistory.routeErrors');
  const [source, setSource] = useState<WaHistorySourceUi>('android_crypt15');
  const [files, setFiles] = useState<Files>(NO_FILES);
  const [hexKey, setHexKey] = useState('');
  const [phase, setPhase] = useState<ImportPhase>('idle');
  const busy = phase !== 'idle';
  // Until /start is sent the run can be stopped (Cancel, close); after
  // that /start owns the import and the dialog waits for its answer.
  const cancellable = phase !== 'starting';
  const [progress, setProgress] = useState<{
    file: WaHistoryFileSlot;
    percent: number;
  } | null>(null);
  const [shown, setShown] = useState(false);
  // The run and its import: an import created but never started is
  // cancelled (left queued it blocks the contact with import_running
  // until the 3 h stale sweep), on Cancel, close, unmount or pagehide.
  const [session] = useState(() =>
    createImportSession({
      requestCancel,
      page: typeof window === 'undefined' ? undefined : window,
    })
  );

  // Unmount drops the key with everything else; this cuts any upload
  // still running off mid-file so it starts nothing after it, and
  // cancels its import.
  useEffect(() => () => session.abandon('unmount'), [session]);

  const mode = keyMode(source);
  const problems = validateImportForm({ source, files, hexKey });
  const problemFor = (slot: WaHistoryFileSlot) =>
    problems.find(
      (p): p is Exclude<ImportFormProblem, { kind: 'bad_key' }> =>
        p.kind !== 'bad_key' && p.slot === slot
    );

  const close = () => {
    setHexKey('');
    session.abandon('user');
    onClose();
  };

  const submit = async () => {
    setShown(true);
    if (problems.length > 0) return;
    // Claimed synchronously: a second click that lands before React has
    // re-rendered the disabled button gets null and creates nothing.
    const signal = session.begin();
    if (!signal) return;
    // Take the key out of state before any request: from here it lives
    // only in this call's body.
    const start = startRequestBody(source, hexKey);
    setHexKey('');
    setPhase('uploading');
    // Given up (Cancel, close, unmount, pagehide): no toast, the session
    // has cancelled the import.
    const fail = (code: unknown) => {
      if (!signal.aborted) toast.error(te(routeErrorKey(code)));
    };
    try {
      // No signal here: aborted mid-request, the import may exist with
      // nobody to cancel it. Its answer reaches session.created instead.
      const created = await fetch(waHistoryUrls.imports(contactId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          files: importRequestFiles(source, files),
        }),
      });
      const cj = (await created.json().catch(() => null)) as {
        importId?: string;
        uploads?: Partial<Record<WaHistoryFileSlot, Upload>>;
        error?: string;
      } | null;
      if (!created.ok || !cj?.importId || !cj.uploads) {
        // An answer that names an import still made one: cancel it.
        if (cj?.importId) {
          session.created({ contactId, importId: cj.importId });
          session.uploadFailed();
        }
        return fail(cj?.error);
      }
      const importId = cj.importId;
      session.created({ contactId, importId });

      const slots = slotsFor(source).filter((s) => files[s]);
      const total = slots.reduce((n, s) => n + (files[s]?.size ?? 0), 0);
      let done = 0;
      for (const slot of slots) {
        const file = files[slot] as File;
        const up = cj.uploads[slot];
        if (signal.aborted) return;
        if (!up) {
          session.uploadFailed();
          return fail(null);
        }
        setProgress({ file: slot, percent: uploadPercent(done, total) });
        const before = done;
        const onProgress = (sent: number) => {
          const percent = uploadPercent(before + sent, total);
          setProgress((p) =>
            p?.file === slot && p.percent === percent
              ? p
              : { file: slot, percent }
          );
        };
        const apiKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
        // Both paths time out (XHR_TIMEOUT_MS per request) and stop on
        // the run's signal.
        const uploaded = await (
          shouldUploadResumably(file.size)
            ? resumableUpload({
                endpoint: tusEndpoint(publicSupabaseUrl()),
                bucket: STAGING_BUCKET,
                path: up.path,
                file,
                auth: { token: up.token, apiKey },
                send: xhrSend,
                signal,
                onProgress,
                refreshToken: () =>
                  requestUploadToken(contactId, importId, slot, signal),
              })
            : signedUpload({
                url: signedUploadUrl(
                  publicSupabaseUrl(),
                  STAGING_BUCKET,
                  up.path,
                  up.token
                ),
                apiKey,
                file,
                send: xhrSend,
                signal,
                onProgress,
              })
        ).then(
          () => true,
          () => false
        );
        if (signal.aborted) return;
        if (!uploaded) {
          session.uploadFailed();
          toast.error(t('uploadFailed', { file: t(`files.${slot}`) }));
          return;
        }
        done += file.size;
      }
      if (signal.aborted) return;
      setProgress({ file: slots[slots.length - 1], percent: 100 });

      // /start owns the import once it answers with a success; no answer
      // (a throw, or the START_TIMEOUT_MS limit) or any other answer and
      // the session cancels it.
      setPhase('starting');
      const started = await session.start(() =>
        fetch(waHistoryUrls.start(contactId, importId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(start),
          signal: AbortSignal.timeout(START_TIMEOUT_MS),
        })
      );
      if (!started.ok) {
        const sj = (await started.json().catch(() => null)) as {
          error?: string;
        } | null;
        onStarted();
        return fail(sj?.error);
      }
      toast.success(t('started'));
      onStarted();
      close();
    } catch {
      fail(null);
    } finally {
      session.finish();
      setPhase('idle');
      setProgress(null);
    }
  };

  const fileField = (slot: WaHistoryFileSlot, accept?: string) => {
    const problem = shown ? problemFor(slot) : undefined;
    const id = `wa-history-${slot}`;
    return (
      <div className="space-y-1">
        <Label htmlFor={id}>
          {t(`files.${slot}`)}
          {(slot === 'wa_db' || slot === 'media') && (
            <span className="text-muted-foreground font-normal">
              {' '}
              {t('optional')}
            </span>
          )}
        </Label>
        <input
          id={id}
          type="file"
          accept={accept}
          disabled={busy}
          className={nativeField}
          aria-invalid={!!problem}
          onChange={(e) =>
            setFiles((f) => ({ ...f, [slot]: e.target.files?.[0] ?? null }))
          }
        />
        <p
          className={
            problem
              ? 'text-destructive text-xs'
              : 'text-muted-foreground text-xs'
          }
        >
          {problem
            ? t(`problems.${problem.kind}`, {
                limit: formatBytes(WA_HISTORY_LIMITS[slot]),
              })
            : t('limit', { limit: formatBytes(WA_HISTORY_LIMITS[slot]) })}
        </p>
      </div>
    );
  };

  return (
    <Dialog open onOpenChange={(next) => !next && cancellable && close()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <div
          role="note"
          className="bg-warning-soft text-warning flex gap-2 rounded-md p-2 text-xs"
        >
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p>{t('warning')}</p>
        </div>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="wa-history-source">{t('source')}</Label>
            <select
              id="wa-history-source"
              value={source}
              disabled={busy}
              className={nativeField}
              onChange={(e) => {
                setSource(e.target.value as WaHistorySourceUi);
                setHexKey('');
              }}
            >
              {WA_HISTORY_SOURCES.map((s) => (
                <option key={s} value={s}>
                  {t(`sources.${s}`)}
                </option>
              ))}
            </select>
          </div>
          {fileField('backup')}
          {mode === 'hex' && (
            <div className="space-y-1">
              <Label htmlFor="wa-history-key">{t('key')}</Label>
              <Input
                id="wa-history-key"
                type="password"
                value={hexKey}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                className="font-mono"
                aria-invalid={
                  shown && problems.some((p) => p.kind === 'bad_key')
                }
                onChange={(e) => setHexKey(e.target.value)}
              />
              <p
                className={
                  shown && problems.some((p) => p.kind === 'bad_key')
                    ? 'text-destructive text-xs'
                    : 'text-muted-foreground text-xs'
                }
              >
                {t('keyHint')}
              </p>
            </div>
          )}
          {mode === 'file' && fileField('key_file')}
          {fileField('wa_db')}
          {fileField('media', '.zip,application/zip')}
        </div>
        {progress && (
          <div className="space-y-1" aria-live="polite">
            <p className="text-muted-foreground text-xs">
              {t('uploading', {
                file: t(`files.${progress.file}`),
                percent: progress.percent,
              })}
            </p>
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress.percent}
              className="bg-muted h-1.5 overflow-hidden rounded-full"
            >
              <div
                className="bg-primary h-full transition-[width]"
                style={{ width: `${progress.percent}%` }}
              />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={!cancellable}>
            {t('cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={busy}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {t('submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
