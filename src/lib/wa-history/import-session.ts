/**
 * The import dialog's run: when an import it created is cancelled.
 *
 * An import is created `queued`, and while it is queued no other import
 * can be created for that customer (409 `import_running`) until the 3 h
 * stale sweep. So an import the dialog gives up on before `/start` has
 * answered is cancelled (`POST …/cancel`; it answers 409 `not_queued`
 * harmlessly once the import has been started), exactly once, whichever
 * way it was given up: Cancel, closing the dialog, unmount, the page
 * going away (`pagehide`, not `beforeunload`: it also fires on mobile and
 * for the back-forward cache, and closing a tab never unmounts), a failed
 * upload, or a `/start` request that got no response, or an answer that
 * is not a success.
 *
 * Pure but for the listener it puts on `page`, so it runs in node tests.
 */

/** How long `/start` may take before the dialog gives up on it. */
export const START_TIMEOUT_MS = 60_000;

export interface PendingImport {
  contactId: string;
  importId: string;
}

/** idle: no run; uploading: creating the import and uploading its
 *  files (cancellable); starting: `/start` sent, it owns the import. */
export type ImportPhase = 'idle' | 'uploading' | 'starting';

/** Who gave up: the person (Cancel, close), React (unmount) or the page. */
export type AbandonReason = 'user' | 'unmount' | 'page';

export interface ImportSession {
  readonly phase: ImportPhase;
  /** Claims the session for one submit; null while a run is going (a
   *  second click must not create a second import). */
  begin(): AbortSignal | null;
  /** The import was created: it is pending until `/start` answers. */
  created(p: PendingImport): void;
  /** Stop the run and cancel its import. Once `/start` is sent only the
   *  page going away cancels (the request dies with the page; a cancel
   *  that arrives after it answers `not_queued`). */
  abandon(reason: AbandonReason): void;
  /** An upload failed: the run ends here, cancel its import. */
  uploadFailed(): void;
  /** Send `/start`. A 2xx answer hands the import over (nothing left to
   *  cancel); a throw (no response) or any other answer (a proxy error
   *  page, an early refusal) cancels it: a cancel after a started import
   *  answers 409 `not_queued` and changes nothing. */
  start<T extends { ok: boolean }>(send: () => Promise<T>): Promise<T>;
  /** The submit is over (whatever happened): a new one may begin. */
  finish(): void;
}

interface Run {
  aborter: AbortController;
  pending: PendingImport | null;
  phase: Exclude<ImportPhase, 'idle'>;
}

export function createImportSession(opts: {
  /** Fire and forget; must outlive the page (`keepalive`). */
  requestCancel: (p: PendingImport) => void;
  /** Where `pagehide` fires: `window` in the browser. */
  page?: EventTarget;
}): ImportSession {
  let run: Run | null = null;

  const cancelPending = (r: Run | null) => {
    const p = r?.pending;
    if (!r || !p) return;
    r.pending = null;
    opts.requestCancel(p);
  };

  const abandon = (reason: AbandonReason) => {
    if (!run) return;
    if (run.phase === 'starting' && reason !== 'page') return;
    run.aborter.abort();
    cancelPending(run);
  };
  const onPageHide = () => abandon('page');

  return {
    get phase() {
      return run?.phase ?? 'idle';
    },
    begin() {
      if (run) return null;
      run = {
        aborter: new AbortController(),
        pending: null,
        phase: 'uploading',
      };
      opts.page?.addEventListener('pagehide', onPageHide);
      return run.aborter.signal;
    },
    created(p) {
      // A run abandoned while the create request was out: its answer
      // still names an import, which nobody will start.
      if (!run || run.aborter.signal.aborted) return opts.requestCancel(p);
      run.pending = p;
    },
    abandon,
    uploadFailed() {
      cancelPending(run);
    },
    async start(send) {
      const r = run;
      if (r) r.phase = 'starting';
      let res;
      try {
        res = await send();
      } catch (err) {
        cancelPending(r);
        throw err;
      }
      if (res.ok) {
        if (r) r.pending = null;
      } else {
        cancelPending(r);
      }
      return res;
    },
    finish() {
      run = null;
      opts.page?.removeEventListener('pagehide', onPageHide);
    },
  };
}
