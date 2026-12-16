// ============================================================
// Getting a gateway session to show a code a phone can scan.
//
// WhatsApp sends some browsers that have no phone linked to a new login
// page (`web.whatsapp.com/login/`). The engine in OpenWA 0.32.1 cannot
// read that page, so the start hangs, with no code and no error, until
// the gateway's own limit (two minutes on ours). OpenWA 0.33.0 can
// (their #2161 and #2162).
//
// Which page a browser gets hangs on a cookie WhatsApp gives it on its
// first visit and the session's browser folder keeps. On 2026-12-16,
// 10 of 36 new browsers got the new page, and asked again every one of
// them got the same page as before. So a session that hangs always will:
// a stop, a logout and a force-kill before the next start were each
// tried, and it hung again. Only another session, with a browser of its
// own, can show a code. Hence: a start that shows nothing is given up
// early, and a new session takes its place, a few times over.
// ============================================================

import { randomBytes } from 'node:crypto';

import {
  OPENWA_TIMEOUT_MS,
  OpenWAError,
  createScopedKey,
  createSession,
  createWebhook,
  deleteSession,
  findScopedKeyIds,
  getSession,
  isOpenWAStartFailure,
  isOpenWATimeout,
  openwaWebhookBaseUrl,
  revokeKey,
  startSession,
} from './openwa-api';
import { generateWebhookSecret } from './whapi-webhook-auth';

/**
 * How long one start may take before its session is given up. Every start
 * that ever showed a code did so within 12 s (production, 13 to 16
 * December 2026: nothing came between 12 s and the limit of 60 s then).
 */
export const OPENWA_START_TRY_MS = 15_000;

/**
 * The time for all starts together. The person waits for one request, and
 * the Cloudflare tunnel in front of the CRM drops one that has not
 * answered within 100 s.
 */
export const OPENWA_START_BUDGET_MS = 80_000;

/**
 * What is left after the last start for the rest: reading the session
 * once more, saving the number, clearing up. The real gateway needs a
 * fraction of a second, also to remove a session that hangs; this is for
 * one that is stuck, where each call would run to its own limit of 30 s.
 */
export const OPENWA_AFTER_START_MS = 10_000;

/**
 * How many starts may fail outright. Unlike one that shows nothing, such
 * a start can be over at once, so the clock alone would allow hundreds.
 */
export const OPENWA_START_FAILURES = 3;

/** The time one request may spend on the gateway. */
export interface StartClock {
  now: () => number;
  /** Every start ends by then. */
  deadline: number;
  /** The time limit for any other call to the gateway, as of now. */
  callMs: () => number;
}

export function startClock(now: () => number = Date.now): StartClock {
  const deadline = now() + OPENWA_START_BUDGET_MS;
  return {
    now,
    deadline,
    // Never less than a second: a clean-up that is not even tried leaves
    // a browser running for nobody.
    callMs: () =>
      Math.min(
        Math.max(deadline + OPENWA_AFTER_START_MS - now(), 1_000),
        OPENWA_TIMEOUT_MS
      ),
  };
}

/** Not one of the sessions showed a code in the time there was. */
export class OpenWANoCodeError extends Error {
  constructor(readonly tries: number) {
    super(`no code to scan from ${tries} new OpenWA session(s)`);
    this.name = 'OpenWANoCodeError';
  }
}

/** A code is there to scan, or the phone is past it. */
const PAST_STARTING = new Set(['qr_ready', 'authenticating', 'ready']);

/**
 * Start a session and say whether it got as far as a code. False only
 * when nothing came within `timeoutMs`; whatever else goes wrong throws.
 */
export async function startShowsCode(args: {
  apiKey: string;
  sessionId: string;
  timeoutMs: number;
  clock: StartClock;
}): Promise<boolean> {
  const { apiKey, sessionId, timeoutMs, clock } = args;
  try {
    await startSession({ apiKey, sessionId, timeoutMs });
    return true;
  } catch (err) {
    if (!isOpenWATimeout(err)) throw err;
  }
  // The code can come just as the limit runs out.
  const session = await getSession({
    apiKey,
    sessionId,
    timeoutMs: Math.min(clock.callMs(), 5_000),
  });
  return session.phone !== null || PAST_STARTING.has(session.status);
}

/** A session of its own for one number, as a row keeps it. */
export interface FreshSession {
  sessionId: string;
  keyId: string;
  /** The operator key scoped to this session. */
  apiKey: string;
  /** Its webhook's secret. */
  secret: string;
}

export type OpenedSession =
  | { ok: true; session: FreshSession }
  /** `clean`: nothing of any try is left on the gateway. */
  | { ok: false; error: unknown; clean: boolean };

/**
 * Open a session that shows a code: create it, mint an operator key
 * scoped to it, point its webhook at the CRM and start it. One that hangs
 * is removed, and another tried, while the clock allows; the last try gets
 * whatever time is left, which helps a server that is busy. One the
 * gateway fails to start is too, up to `OPENWA_START_FAILURES` times. Any
 * other failure ends it at once. A session that came to nothing never
 * stays behind if the gateway lets us remove it, because it keeps an
 * engine running and a key that can drive it.
 */
export async function openFreshSession(args: {
  adminKey: string;
  clock: StartClock;
}): Promise<OpenedSession> {
  const { adminKey, clock } = args;
  const { now, deadline, callMs } = clock;
  let clean = true;
  let failures = 0;
  for (let tries = 1; ; tries++) {
    let sessionId: string | null = null;
    let keyId: string | null = null;
    let error: unknown;
    try {
      // A random name: OpenWA names are unique gateway-wide, and the label
      // a person types is neither unique nor in OpenWA's [a-z0-9-] alphabet.
      const created = await createSession({
        adminKey,
        name: `wacrm-${randomBytes(6).toString('hex')}`,
        timeoutMs: callMs(),
      });
      sessionId = created.id;
      const key = await createScopedKey({
        adminKey,
        sessionId,
        timeoutMs: callMs(),
      });
      keyId = key.id;
      const secret = generateWebhookSecret();
      await createWebhook({
        adminKey,
        sessionId,
        url: `${openwaWebhookBaseUrl()}/api/whatsapp/openwa/webhook`,
        secret,
        timeoutMs: callMs(),
      });
      const left = Math.max(deadline - now(), 1_000);
      const shown = await startShowsCode({
        apiKey: adminKey,
        sessionId,
        timeoutMs: left < 2 * OPENWA_START_TRY_MS ? left : OPENWA_START_TRY_MS,
        clock,
      });
      if (shown) {
        return {
          ok: true,
          session: { sessionId, keyId, apiKey: key.apiKey, secret },
        };
      }
      error = new OpenWANoCodeError(tries);
    } catch (err) {
      error = err;
      // The gateway may still finish a create we stopped waiting for, and
      // nothing on our side names that session.
      if (!sessionId && isOpenWATimeout(err)) clean = false;
    }
    if (
      sessionId &&
      !(await undoGatewaySide(adminKey, sessionId, keyId, clock))
    ) {
      clean = false;
    }
    const failed = sessionId !== null && isOpenWAStartFailure(error);
    if (failed) failures++;
    const again = failed
      ? failures < OPENWA_START_FAILURES
      : error instanceof OpenWANoCodeError;
    // With one left behind no other is opened: each would be another
    // browser running for nobody.
    if (!clean || !again || deadline - now() < OPENWA_START_TRY_MS) {
      return { ok: false, error, clean };
    }
    console.warn(
      `[openwa connect] ${failed ? 'failed' : 'no code'} on try ${tries}; trying a new session`
    );
  }
}

/**
 * Best effort: each step is logged and never masks the original error.
 * Returns whether everything was removed.
 *
 * With no key id the mint may still have succeeded (its answer lost to a
 * timeout, or missing its id), leaving a live operator key for this
 * session; find it by the name the mint gives it and revoke that.
 */
export async function undoGatewaySide(
  adminKey: string,
  sessionId: string,
  keyId: string | null,
  clock: StartClock
): Promise<boolean> {
  const { callMs } = clock;
  let clean = true;
  let keyIds: string[] = keyId ? [keyId] : [];
  if (!keyId) {
    try {
      keyIds = await findScopedKeyIds({
        adminKey,
        sessionId,
        timeoutMs: callMs(),
      });
    } catch (e) {
      clean = false;
      console.error('[openwa connect] cleanup: key lookup failed:', e);
    }
  }
  for (const id of keyIds) {
    try {
      await revokeKey({ adminKey, keyId: id, timeoutMs: callMs() });
    } catch (e) {
      clean = false;
      console.error('[openwa connect] cleanup: revoke key failed:', e);
    }
  }
  try {
    await deleteSession({ adminKey, sessionId, timeoutMs: callMs() });
  } catch (e) {
    // Gone already is what we want.
    if (!(e instanceof OpenWAError && e.status === 404)) {
      clean = false;
      console.error('[openwa connect] cleanup: delete session failed:', e);
    }
  }
  return clean;
}
