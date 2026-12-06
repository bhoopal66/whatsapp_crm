'use client';

// Import a customer's WhatsApp history from a phone backup (migration
// 400): POST …/imports for signed upload slots, upload each file to the
// private staging bucket (resumable TUS from 6 MiB up, authorised by the
// slot's signed token: lib/wa-history/upload.ts), then POST …/start with
// the key. The key lives
// only in this component's state: never logged, never stored, cleared on
// submit, on close and on unmount.

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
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
import { createClient } from '@/lib/supabase/client';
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
  resumableUpload,
  shouldUploadResumably,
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

/**
 * Cancel the import created but not started, once (fire and forget:
 * the dialog may be gone; `keepalive` lets it outlive the page). A
 * failure leaves it for the stale sweep.
 */
function cancelPending(
  pending: RefObject<{ contactId: string; importId: string } | null>
) {
  const p = pending.current;
  if (!p) return;
  pending.current = null;
  void fetch(waHistoryUrls.cancel(p.contactId, p.importId), {
    method: 'POST',
    keepalive: true,
  }).catch(() => undefined);
}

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
  const sb = useMemo(() => createClient(), []);
  const [source, setSource] = useState<WaHistorySourceUi>('android_crypt15');
  const [files, setFiles] = useState<Files>(NO_FILES);
  const [hexKey, setHexKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{
    file: WaHistoryFileSlot;
    percent: number;
  } | null>(null);
  const [shown, setShown] = useState(false);
  const closed = useRef(false);
  const aborter = useRef<AbortController | null>(null);
  // An import created but not yet handed to /start. Abandoned, it is
  // cancelled: left queued it would block the contact (import_running)
  // until the 3 h stale sweep.
  const pending = useRef<{ contactId: string; importId: string } | null>(null);

  // Unmount drops the key with everything else; this marks any upload
  // still running as abandoned (and cuts a resumable one off mid-file)
  // so it starts nothing after it, and cancels its import.
  useEffect(
    () => () => {
      closed.current = true;
      aborter.current?.abort();
      cancelPending(pending);
    },
    []
  );

  const mode = keyMode(source);
  const problems = validateImportForm({ source, files, hexKey });
  const problemFor = (slot: WaHistoryFileSlot) =>
    problems.find(
      (p): p is Exclude<ImportFormProblem, { kind: 'bad_key' }> =>
        p.kind !== 'bad_key' && p.slot === slot
    );

  const close = () => {
    setHexKey('');
    closed.current = true;
    onClose();
  };

  const submit = async () => {
    setShown(true);
    if (problems.length > 0 || busy) return;
    // Take the key out of state before any request: from here it lives
    // only in this call's body.
    const start = startRequestBody(source, hexKey);
    setHexKey('');
    setBusy(true);
    const fail = (code: unknown) => {
      toast.error(te(routeErrorKey(code)));
      setBusy(false);
      setProgress(null);
    };
    try {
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
      if (!created.ok || !cj?.importId || !cj.uploads) return fail(cj?.error);
      pending.current = { contactId, importId: cj.importId };
      const abandon = () => cancelPending(pending);

      const slots = slotsFor(source).filter((s) => files[s]);
      const total = slots.reduce((n, s) => n + (files[s]?.size ?? 0), 0);
      let done = 0;
      for (const slot of slots) {
        const file = files[slot] as File;
        const up = cj.uploads[slot];
        if (closed.current) return abandon();
        if (!up) return fail(null);
        setProgress({ file: slot, percent: uploadPercent(done, total) });
        const before = done;
        let uploaded: boolean;
        if (shouldUploadResumably(file.size)) {
          aborter.current = new AbortController();
          uploaded = await resumableUpload({
            endpoint: tusEndpoint(publicSupabaseUrl()),
            bucket: 'wa-history-staging',
            path: up.path,
            file,
            auth: {
              token: up.token,
              apiKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            },
            send: xhrSend,
            signal: aborter.current.signal,
            onProgress: (sent) => {
              const percent = uploadPercent(before + sent, total);
              setProgress((p) =>
                p?.file === slot && p.percent === percent
                  ? p
                  : { file: slot, percent }
              );
            },
          }).then(
            () => true,
            () => false
          );
        } else {
          const { error } = await sb.storage
            .from('wa-history-staging')
            .uploadToSignedUrl(up.path, up.token, file);
          uploaded = !error;
        }
        if (closed.current) return abandon();
        if (!uploaded) {
          abandon();
          toast.error(t('uploadFailed', { file: t(`files.${slot}`) }));
          setBusy(false);
          setProgress(null);
          return;
        }
        done += file.size;
      }
      if (closed.current) return abandon();
      setProgress({ file: slots[slots.length - 1], percent: 100 });

      // /start owns the import from here, whatever it answers.
      pending.current = null;
      const started = await fetch(waHistoryUrls.start(contactId, cj.importId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(start),
      });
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
    <Dialog open onOpenChange={(next) => !next && !busy && close()}>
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
          <Button variant="outline" onClick={close} disabled={busy}>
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
