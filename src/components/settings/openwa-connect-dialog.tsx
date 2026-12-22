'use client';

// ============================================================
// Settings → WhatsApp → Numbers: linking a phone with a QR code (OpenWA).
//
// Name → "Show the QR code" (POST creates the session) → poll the status route
// until the phone scans the QR → "Connected". Every decision is the
// reducer in lib/whatsapp/openwa-connect.ts; this file only renders it
// and does the fetches. Closing before the phone is linked DELETEs the
// half-made number, because an unlinked session keeps an engine and a
// scoped key alive on the gateway; when the dialog cannot know whether
// the phone linked meanwhile (it gave up, or is closed mid-poll), it
// asks once first and keeps a number that turns out linked.
//
// With `relinkConfigId` it is "Scan again" for a number whose phone was
// logged out: no name, no create, the existing session's QR, and closing
// never deletes anything (the reducer's `relink` flag).
// ============================================================

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { CheckCircle2, Loader2, TriangleAlert } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useFailureWords } from '@/hooks/use-failure-words';
import { RequestError } from '@/lib/http/failure';
import { MAX_CHANNEL_LABEL_LEN } from '@/lib/whatsapp/channel-management';
import {
  OPENWA_NO_CODE,
  OPENWA_SLOW_START_MS,
  PHONE_ALREADY_CONNECTED,
  openwaPollDelayMs,
  connectReducer,
  initialConnectState,
  cleanupPlan,
  isPolling,
  isStarting,
  openwaSessionUrls,
  openwaStatusLabelKey,
  settleUnfinishedSession,
  OPENWA_ADMIN_BASE,
} from '@/lib/whatsapp/openwa-connect';

type SessionUrls = ReturnType<typeof openwaSessionUrls>;

/**
 * "Scan again" asks the server to start the session, once per begin: a
 * phone WhatsApp logged out leaves it stopped, with no QR, until then.
 * Resolves with the server's error text when the start did not take;
 * the poll waits for this answer.
 */
async function requestStart(
  baseUrl: string,
  configId: string
): Promise<{
  ok: boolean;
  noCode?: boolean;
  error?: string;
  leftover?: boolean;
}> {
  try {
    const res = await fetch(openwaSessionUrls(baseUrl).start(configId), {
      method: 'POST',
    });
    const body = await res.json().catch(() => ({}));
    const leftover = body?.leftover === true;
    if (res.ok) return { ok: true, leftover };
    return {
      ok: false,
      noCode: body?.code === OPENWA_NO_CODE,
      error: typeof body?.error === 'string' ? body.error : undefined,
      leftover,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Best-effort removal of a session that never linked. Returns what went
 * wrong in `words`, or null; `onIncomplete` runs when the row went but
 * the gateway could not be reached, so the session may still be running
 * there.
 */
async function removeSession(
  urls: SessionUrls,
  configId: string,
  onIncomplete: () => void,
  words: (failure: unknown) => string
): Promise<string | null> {
  try {
    const res = await fetch(urls.session(configId), {
      method: 'DELETE',
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      if (body?.gatewayCleanup === 'incomplete') onIncomplete();
      return null;
    }
    return words(new RequestError(res.status, body));
  } catch (err) {
    return words(err);
  }
}

/** One status read, for the late-link check; null when it did not answer. */
async function checkSession(
  urls: SessionUrls,
  configId: string
): Promise<{ status: string; phone: string | null } | null> {
  try {
    // Its own gateway read: the poll's shared one can predate a scan.
    const res = await fetch(urls.freshStatus(configId), {
      cache: 'no-store',
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body?.status !== 'string') return null;
    return {
      status: body.status,
      phone: typeof body.phone === 'string' ? body.phone : null,
    };
  } catch {
    return null;
  }
}

export function OpenWAConnectDialog({
  open,
  onOpenChange,
  onChanged,
  baseUrl = OPENWA_ADMIN_BASE,
  relinkConfigId = null,
  title,
  description,
  suggestedName = '',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * The list may be out of date: a phone linked or was refused, or the
   * dialog closed and what it left is settled (removed, or kept because
   * its phone may still be linking).
   */
  onChanged: () => void;
  /**
   * The routes to drive: the admin's by default, or a person's own
   * (`OPENWA_PERSONAL_BASE`), which share the same shape.
   */
  baseUrl?: string;
  /** "Scan again": show this existing number's QR instead of creating one. */
  relinkConfigId?: string | null;
  /** Instead of the standard texts, for a number with a use of its own. */
  title?: string;
  description?: string;
  /** The name a new number starts with. */
  suggestedName?: string;
}) {
  const t = useTranslations('Settings.numbers');
  const failureWords = useFailureWords();
  const urls = openwaSessionUrls(baseUrl);
  const [state, dispatch] = useReducer(connectReducer, initialConnectState);
  const [label, setLabel] = useState(suggestedName);
  const [pollSeq, setPollSeq] = useState(0);
  // Bumped on every close: a POST still in flight when the admin closes
  // the dialog sees the mismatch and removes the session it created.
  const generation = useRef(0);
  // A retry awaits the late-link check before `start` guards re-entry;
  // a second click meanwhile must not settle and create twice.
  const settling = useRef(false);
  const onChangedRef = useRef(onChanged);
  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  const polling = isPolling(state);
  const configId = state.configId;
  // Relink mode is latched in the state once it starts, so a parent that
  // drops the id mid-dialog cannot turn it into a create.
  const relinkMode = relinkConfigId !== null || state.relink;

  // One poll per tick; the next is scheduled only after this one has
  // answered, so a slow tunnel never stacks requests. The first poll
  // after create runs at once.
  // A hidden tab does not poll: it waits for the tab to be shown again.
  useEffect(() => {
    if (!polling || !configId || state.startPending) return;
    let alive = true;
    const delay = openwaPollDelayMs(pollSeq, document.hidden);
    if (delay === null) {
      const onVisible = () => {
        if (!document.hidden) setPollSeq((n) => n + 1);
      };
      document.addEventListener('visibilitychange', onVisible);
      return () => {
        alive = false;
        document.removeEventListener('visibilitychange', onVisible);
      };
    }
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(openwaSessionUrls(baseUrl).status(configId), {
          cache: 'no-store',
        });
        const body = await res.json().catch(() => ({}));
        if (!alive) return;
        if (res.ok && typeof body?.status === 'string') {
          dispatch({
            type: 'polled',
            status: body.status,
            qrCode: typeof body.qrCode === 'string' ? body.qrCode : null,
            phone: typeof body.phone === 'string' ? body.phone : null,
            at: Date.now(),
          });
        } else if (
          res.status === 409 &&
          body?.code === PHONE_ALREADY_CONNECTED &&
          typeof body.error === 'string'
        ) {
          dispatch({ type: 'refused', error: body.error });
        } else {
          dispatch({ type: 'pollFailed', at: Date.now() });
        }
      } catch {
        if (alive) dispatch({ type: 'pollFailed', at: Date.now() });
      } finally {
        if (alive) setPollSeq((n) => n + 1);
      }
    }, delay);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [polling, configId, pollSeq, baseUrl, state.startPending]);

  // The server tries one session after another while WhatsApp shows no
  // code, and gives a number that holds a login a long try: say that it
  // can take a while, or a long wait looks like a hang.
  const starting = isStarting(state);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!starting) return;
    const timer = setTimeout(() => setSlow(true), OPENWA_SLOW_START_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [starting]);

  // The server removed the number of a phone it refused: nothing to retry.
  const refused = state.failure === 'refused';
  useEffect(() => {
    if (state.phase === 'connected' || refused) onChangedRef.current();
  }, [state.phase, refused]);

  // The answer is read: the poll starts only after it, and a start that
  // failed ends in the failed state, where Retry is.
  const beginStart = useCallback(
    async (id: string) => {
      const gen = generation.current;
      const answer = await requestStart(baseUrl, id);
      if (gen !== generation.current) return;
      dispatch({ type: 'startAnswered', ...answer });
      if (answer.ok && answer.leftover) toast.warning(t('openwa.leftover'));
    },
    [baseUrl, t]
  );

  // "Scan again" starts polling as soon as the dialog opens.
  useEffect(() => {
    if (!open || !relinkConfigId || state.phase !== 'idle') return;
    setPollSeq(0);
    dispatch({ type: 'relink', configId: relinkConfigId, at: Date.now() });
    void beginStart(relinkConfigId);
  }, [open, relinkConfigId, state.phase, beginStart]);

  function rescan() {
    const id = state.relink ? state.configId : relinkConfigId;
    if (!id || polling) return;
    setPollSeq(0);
    dispatch({ type: 'relink', configId: id, at: Date.now() });
    void beginStart(id);
  }

  async function connect() {
    if (relinkMode) return;
    if (state.phase === 'creating' || polling || settling.current) return;
    // A retry after a failed link starts a fresh session; the old one
    // would otherwise linger on the gateway.
    const gen = generation.current;
    const plan = cleanupPlan(state);
    if (plan !== 'none' && state.configId) {
      settling.current = true;
      const outcome = await settleUnfinishedSession(
        plan,
        cleanupDeps(state.configId)
      ).finally(() => {
        settling.current = false;
      });
      if (gen !== generation.current) return;
      // Scanned after the dialog gave up: that number is the one wanted.
      if (outcome?.kind === 'kept') {
        dispatch({ type: 'lateLinked', phone: outcome.phone });
        return;
      }
    }
    setPollSeq(0);
    dispatch({ type: 'start' });
    try {
      const res = await fetch(urls.create, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: label.trim() }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && typeof body?.configId === 'string') {
        if (gen !== generation.current) {
          void cleanupDeps(body.configId).remove();
          return;
        }
        dispatch({ type: 'created', configId: body.configId, at: Date.now() });
        return;
      }
      if (gen !== generation.current) return;
      dispatch({
        type: 'createFailed',
        notConfigured: body?.error === 'openwa_not_configured',
        noCode: body?.code === OPENWA_NO_CODE,
        error: typeof body?.error === 'string' ? body.error : undefined,
        leftover: body?.leftover === true,
      });
    } catch {
      if (gen === generation.current) {
        dispatch({ type: 'createFailed', notConfigured: false });
      }
    }
  }

  function cleanupDeps(id: string) {
    return {
      checkStatus: () => checkSession(urls, id),
      remove: () =>
        removeSession(
          urls,
          id,
          () => toast.warning(t('openwa.gatewayIncomplete')),
          failureWords
        ),
    };
  }

  function close() {
    generation.current += 1;
    const plan = cleanupPlan(state);
    if (plan !== 'none' && state.configId) {
      const id = state.configId;
      dispatch({ type: 'cancel' });
      void settleUnfinishedSession(plan, cleanupDeps(id)).then((outcome) => {
        if (outcome?.kind === 'kept') {
          toast.success(t('openwa.lateLinked'));
        } else if (outcome?.kind === 'leftForSweep') {
          toast.info(t('openwa.leftLinking'));
        } else if (outcome?.kind === 'removeFailed') {
          toast.error(t('openwa.cancelFailed', { error: outcome.error }));
        }
        onChangedRef.current();
      });
    } else {
      // "Scan again" may have been closed as its phone was linking.
      onChangedRef.current();
    }
    dispatch({ type: 'reset' });
    setLabel(suggestedName);
    onOpenChange(false);
  }

  const busy = state.phase === 'creating' || polling;
  const phone = state.phone?.replace(/^\+/, '');
  // On "Scan again" a passing `disconnected` is the session we just asked
  // the server to start (requestStart), not a failure: label it as
  // starting.
  const statusLabel = state.lastStatus
    ? t(
        `openwa.status.${
          state.relink && state.lastStatus === 'disconnected'
            ? 'starting'
            : openwaStatusLabelKey(state.lastStatus)
        }`
      )
    : null;

  let failureText: string | null = null;
  if (state.phase === 'failed') {
    failureText =
      state.failure === 'notConfigured'
        ? t('openwa.notConfigured')
        : state.failure === 'timedOut'
          ? t('openwa.timedOut')
          : state.failure === 'noCode'
            ? t('openwa.noCode')
            : state.failure === 'notLinked'
              ? t('openwa.notLinked', { status: statusLabel ?? '' })
              : state.error || t('openwa.createFailed');
    if (state.leftover) failureText += ` ${t('openwa.leftover')}`;
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => (o ? onOpenChange(true) : close())}
    >
      <DialogContent className="border-border bg-popover text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {title ??
              (relinkMode ? t('openwa.relinkTitle') : t('openwa.title'))}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {description ??
              (relinkMode ? t('openwa.relinkDesc') : t('openwa.desc'))}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {!relinkMode &&
            (state.phase === 'idle' ||
              state.phase === 'creating' ||
              state.phase === 'failed') && (
              <div className="space-y-1.5">
                <Label htmlFor="openwa-number-name">{t('nameLabel')}</Label>
                <Input
                  id="openwa-number-name"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  maxLength={MAX_CHANNEL_LABEL_LEN}
                  placeholder={t('namePlaceholder')}
                  disabled={busy}
                  className="border-border text-foreground"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void connect();
                    }
                  }}
                />
              </div>
            )}

          {(state.phase === 'creating' || state.phase === 'waitingForQr') && (
            <p className="text-muted-foreground flex items-center gap-2 text-sm">
              <Loader2 className="size-4 animate-spin" />
              {state.phase === 'creating'
                ? t('openwa.creating')
                : (statusLabel ?? t('openwa.status.starting'))}
            </p>
          )}

          {starting && slow && (
            <p role="status" className="text-muted-foreground text-xs">
              {t('openwa.slowStart')}
            </p>
          )}

          {state.phase === 'showingQr' && state.qrCode && (
            <div className="flex flex-col items-center gap-3">
              {/* A white plate behind the code in both modes: a QR on a
                  dark surface does not scan reliably. */}
              {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL; next/image adds nothing */}
              <img
                src={state.qrCode}
                alt={t('openwa.qrAlt')}
                className="border-border size-56 rounded-md border bg-white p-2"
              />
              <p className="text-foreground text-center text-sm">
                {t('openwa.steps')}
              </p>
              {statusLabel && (
                <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
                  <Loader2 className="size-3 animate-spin" />
                  {statusLabel}
                </p>
              )}
            </div>
          )}

          {state.phase === 'linking' && (
            <p className="text-muted-foreground flex items-center gap-2 text-sm">
              <Loader2 className="size-4 animate-spin" />
              {t('openwa.status.linking')}
            </p>
          )}

          {state.phase === 'connected' && (
            <p className="border-success/30 bg-success-soft text-success flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
              <CheckCircle2 className="size-4 shrink-0" />
              {phone
                ? t('openwa.connected', { phone })
                : t('openwa.connectedNoPhone')}
            </p>
          )}

          {failureText && (
            <p className="border-destructive/30 bg-destructive-soft text-destructive flex items-start gap-2 rounded-md border px-3 py-2 text-sm">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0">{failureText}</span>
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            {state.phase === 'connected' ? t('openwa.close') : t('cancel')}
          </Button>
          {relinkMode && state.phase === 'failed' && !refused && (
            <Button onClick={rescan}>{t('openwa.retry')}</Button>
          )}
          {!relinkMode &&
            state.phase !== 'connected' &&
            state.failure !== 'notConfigured' && (
              <Button onClick={() => void connect()} disabled={busy}>
                {busy ? <Loader2 className="size-4 animate-spin" /> : null}
                {state.phase === 'failed'
                  ? t('openwa.retry')
                  : t('openwa.connect')}
              </Button>
            )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
