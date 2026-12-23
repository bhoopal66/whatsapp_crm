// ============================================================
// OpenWA numbers, server side: connect, live status and disconnect.
//
// Shared by the admin routes (`/api/whatsapp/config/openwa/*`) and the
// self-service ones (`/api/whatsapp/personal/*`, a person's own number)
// and the number for automatic messages (`/api/staff-alerts/number/*`).
// `db` is the service role: no session may write whatsapp_config (322),
// so every statement here names the account. Each route decides
// who the caller is and which row they may name; everything after that
// is the same, so it lives here once.
// ============================================================

import { withChannelSecrets } from '@/lib/whatsapp/channel-secrets';
import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt, encrypt } from './encryption';
import {
  OpenWAError,
  getQr,
  getSession,
  openwaAdminApiKey,
  isOpenWAStartFailure,
  isOpenWAStartUnderWay,
  startSession,
  stopSession,
  updateWebhook,
  type OpenWASession,
} from './openwa-api';
import {
  OPENWA_NO_CODE,
  PHONE_ALREADY_CONNECTED,
  mayBeLinkedStatus,
} from './openwa-connect';
import { teardownOpenWASession } from './openwa-cleanup';
import {
  OPENWA_START_TRY_MS,
  OpenWANoCodeError,
  openFreshSession,
  startClock,
  startShowsCode,
  undoGatewaySide,
  type StartClock,
} from './openwa-start';
import {
  forgetOpenWAStarted,
  noteOpenWAScanWanted,
  noteOpenWAStarted,
  openwaStartedAt,
} from './openwa-wanted';
import {
  personalNumbersAdmin,
  promoteOldestToPrimary,
} from './personal-numbers';
import { messagesWaitingResponse, waitingMessages } from './waiting-messages';

/** A failure the connect turns into its own answer (after the undo). */
class ConnectRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code);
  }
}

/**
 * Connect a number on the self-hosted OpenWA gateway. One action, in
 * this order: open a session that shows a code (`openFreshSession`,
 * which tries again with a new one while a start hangs), save the row.
 * The QR comes later from the status probe. The admin key stays in the
 * environment; the row holds only the scoped key and the webhook secret,
 * both encrypted (row mapping: migration 144).
 *
 * Anything that fails after the session exists undoes the gateway side
 * (revoke the key, delete the session), because an orphan session keeps
 * an engine running and a key that can drive it.
 *
 * `personal` saves the person's own number (migration 190): never the
 * default, owned by `userId`. A shared number is the default when it is
 * the account's first shared one; personal numbers do not count.
 *
 * `automation` saves the number only the automatic messages to staff go
 * out from (443): never the default, allocated to nobody, one per
 * workspace, and not counted as a shared one either.
 *
 * Answers `{ configId }`, or `{ error }` with 503 `openwa_not_configured`,
 * 409 `already_connected` (personal: the one-per-person index;
 * automation: the one-per-workspace index), 403
 * `not_allowed` (personal: 190's PERSONAL_NOT_ALLOWED refusal), 502 for
 * a gateway refusal (with `code` `OPENWA_NO_CODE` when no session showed
 * a code) and 500 otherwise; `leftover: true` beside an error when
 * something may be left on the gateway.
 */
export async function connectOpenWANumber(args: {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  label: string;
  personal: boolean;
  automation?: boolean;
}): Promise<NextResponse> {
  const { db, accountId, userId, label, personal } = args;
  const automation = args.automation === true;
  const adminKey = openwaAdminApiKey();
  if (!adminKey) {
    return NextResponse.json(
      { error: 'openwa_not_configured' },
      { status: 503 }
    );
  }

  const clock = startClock();
  const opened = await openFreshSession({ adminKey, clock });
  if (!opened.ok) {
    console.error('[openwa connect] failed:', opened.error);
    return connectFailed(opened.error, opened.clean);
  }
  const { sessionId, keyId, apiKey, secret } = opened.session;
  try {
    let isPrimary = false;
    if (!personal && !automation) {
      // First shared number in the account becomes the primary, as on
      // the Whapi connect path: the one-primary index (046) refuses a
      // second. Personal numbers can never be it (190), nor can the
      // number for automatic messages (443).
      const { count: siblingCount } = await db
        .from('whatsapp_config')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .eq('is_personal', false)
        .eq('automation_only', false);
      isPrimary = (siblingCount ?? 0) === 0;
    }
    const newRow = {
      account_id: accountId,
      user_id: userId,
      provider: 'openwa',
      label:
        label ||
        (automation
          ? 'Automatic messages'
          : personal
            ? 'Personal WhatsApp'
            : 'WhatsApp (OpenWA)'),
      is_primary: isPrimary,
      ...(personal ? { is_personal: true } : {}),
      ...(automation ? { automation_only: true, access_restricted: true } : {}),
      phone_number_id: sessionId,
      access_token: encrypt(apiKey),
      verify_token: encrypt(secret),
      // Filled with the number once the phone links (status probe).
      waba_id: null,
      status: 'disconnected',
    };
    let { data: inserted, error: insertError } = await db
      .from('whatsapp_config')
      .insert(newRow)
      .select('id')
      .single();
    // Two first-connects at once both counted zero siblings; keep the
    // second as a non-default number rather than losing it.
    if (
      insertError?.code === '23505' &&
      insertError.message.includes('idx_whatsapp_config_one_primary')
    ) {
      ({ data: inserted, error: insertError } = await db
        .from('whatsapp_config')
        .insert({ ...newRow, is_primary: false })
        .select('id')
        .single());
    }
    // Two personal connects at once: the one-per-person index keeps the
    // first, and this one's session is undone below. The same for the
    // number for automatic messages and its one-per-workspace index.
    if ((personal || automation) && insertError?.code === '23505') {
      throw new ConnectRefused(409, 'already_connected');
    }
    // The permission was revoked (or the person deactivated) between the
    // route's check and this insert: 190's trigger has the last word.
    if (insertError?.hint === 'PERSONAL_NOT_ALLOWED') {
      throw new ConnectRefused(403, 'not_allowed');
    }
    if (insertError || !inserted?.id) {
      throw new Error(
        `whatsapp_config insert failed: ${insertError?.message ?? 'no id'}`
      );
    }

    return NextResponse.json({ configId: inserted.id as string });
  } catch (err) {
    console.error('[openwa connect] failed:', err);
    const clean = await undoGatewaySide(adminKey, sessionId, keyId, clock);
    if (err instanceof ConnectRefused) {
      return NextResponse.json(
        { error: err.code, leftover: leftoverFlag(clean) },
        { status: err.status }
      );
    }
    return connectFailed(err, clean);
  }
}

/** For a screen that does not know `OPENWA_NO_CODE`. */
const NO_CODE_TEXT =
  'WhatsApp showed no code to scan, although the CRM tried several times. Try again in a few minutes.';

/**
 * Answered beside whatever else went on when something could not be
 * removed from the gateway; the dialog says so in the person's language.
 * JSON leaves the key out when all is clean.
 */
const leftoverFlag = (clean: boolean): true | undefined =>
  clean ? undefined : true;

function connectFailed(err: unknown, clean: boolean): NextResponse {
  const noCode = err instanceof OpenWANoCodeError;
  return NextResponse.json(
    {
      error: explainConnectFailure(err, clean),
      ...(noCode ? { code: OPENWA_NO_CODE } : {}),
      leftover: leftoverFlag(clean),
    },
    { status: noCode || err instanceof OpenWAError ? 502 : 500 }
  );
}

function explainConnectFailure(err: unknown, clean: boolean): string {
  if (err instanceof OpenWAError) {
    if (err.isAuthError) {
      return 'The OpenWA gateway refused this server’s admin key (OPENWA_API_KEY).';
    }
    if (err.status === 503) {
      return 'The OpenWA gateway is not reachable. Check that it is running.';
    }
    return `The OpenWA gateway refused the connection: ${err.message}.`;
  }
  if (err instanceof OpenWANoCodeError) return NO_CODE_TEXT;
  return clean
    ? 'The number could not be saved. Nothing was left on the gateway.'
    : 'The number could not be saved.';
}

const ROW_COLUMNS =
  'id, phone_number_id, waba_id, status, connected_at, is_personal';

export interface OpenWARow {
  id: string;
  phone_number_id: string | null;
  access_token: string | null;
  waba_id: string | null;
  status: string | null;
  connected_at: string | null;
  is_personal?: boolean | null;
}

/**
 * One OpenWA row of the account, or null. With `ownerId` only that
 * person's personal number matches: anyone else's, and every shared
 * number, read as absent, so the self-service routes answer 404.
 * Without it only shared (company) numbers match, so the company "Scan
 * again" (start) never restarts a staff member's personal number: only
 * its owner links it again, from their own profile. `includePersonal`
 * is for the admin's remove and status reads, which do reach a personal
 * number (an admin disconnects a leaver's, or one whose permission is
 * being withdrawn); the status read never hands out its QR code
 * (`probeOpenWANumber`'s `withoutQr`).
 *
 * The number for automatic messages (443) matches only with `automation`,
 * and then nothing else does. Every other caller, `includePersonal`
 * too, reads it as absent: no company route may touch it.
 */
export async function loadOpenWARow(
  db: SupabaseClient,
  args: {
    accountId: string;
    configId: string;
    ownerId?: string;
    includePersonal?: boolean;
    automation?: true;
  }
): Promise<OpenWARow | null> {
  let query = db
    .from('whatsapp_config')
    .select(ROW_COLUMNS)
    .eq('account_id', args.accountId)
    .eq('provider', 'openwa')
    .eq('id', args.configId)
    .eq('automation_only', args.automation === true);
  if (args.ownerId !== undefined) {
    query = query.eq('is_personal', true).eq('user_id', args.ownerId);
  } else if (args.includePersonal !== true) {
    query = query.eq('is_personal', false);
  }
  const { data, error } = await query.maybeSingle();
  // A failed read is not "absent": callers answer 404 / success on null.
  if (error) throw new Error(`loadOpenWARow: ${error.message}`);
  if (!data) return null;
  const [row] = await withChannelSecrets(
    [data as Omit<OpenWARow, 'access_token'>],
    ['access_token']
  );
  return row;
}

/**
 * The live state of a number, what the connect dialog polls: `{ status,
 * qrCode?, phone? }` in OpenWA's own words. Uses the row's scoped key,
 * never the admin key, so a row can only ever ask about its own session.
 *
 * On `ready` it writes `connected`, the number and `connected_at` for
 * the FIRST link only (`connected_at IS NULL`). After that the row's
 * status belongs to the health sweep alone: the Settings list calls this
 * to show live state, and a write here would flip a number that went
 * down back to 'connected' silently, so the sweep would never see the
 * transition and owners would never get the "connected again" alert.
 * The answer still carries the live state either way, and
 * `answerOpenWAStatus` (`channel-health.ts`), which the status routes
 * call, has the sweep's own check of that one number run at once.
 *
 * The number (`waba_id`) is not status, so it follows the phone after
 * the first link too: written alone, never with `status`, whenever the
 * session reports a different phone. A first link the health sweep
 * stamped without a phone, or a re-link to another handset, would
 * otherwise show the old number (or none) forever.
 */
/**
 * Whether the phone that just scanned a QR is already connected on this
 * instance as another number: the Whapi route's "same phone twice" guard
 * for a phone that only becomes known at the first link. A company phone
 * scanned into "My WhatsApp" would otherwise deliver every company chat a
 * second time, as that person's personal chats.
 *
 * Whapi and OpenWA rows keep their phone in `waba_id`; a Meta row keeps
 * the WABA id there and no phone, so it cannot be compared. Every
 * workspace counts, so `admin` is the service role, but a row of another
 * workspace only while it is really connected: it must not be able to
 * log a phone out here by naming it (322). Returns the refusal text or
 * null; throws when the rows cannot be read.
 */
export async function phoneAlreadyConnected(
  admin: SupabaseClient,
  row: { id: string; accountId: string },
  phone: string
): Promise<string | null> {
  const { data, error } = await admin
    .from('whatsapp_config')
    .select('id, account_id, label, is_personal, status, connected_at')
    .in('provider', ['whapi', 'openwa'])
    .in('waba_id', [phone, `+${phone}`])
    .neq('id', row.id);
  if (error) throw new Error(`phoneAlreadyConnected: ${error.message}`);
  const rows = (data ?? []) as Array<{
    account_id: string;
    label: string | null;
    is_personal: boolean | null;
    status: string | null;
    connected_at: string | null;
  }>;
  const clashes = rows.filter(
    (r) =>
      r.account_id === row.accountId ||
      (r.connected_at != null && r.status === 'connected')
  );
  if (clashes.length === 0) return null;
  const clash =
    clashes.find((r) => r.account_id === row.accountId) ?? clashes[0];
  const where =
    clash.account_id !== row.accountId
      ? 'in another workspace'
      : clash.is_personal
        ? 'as somebody’s personal number'
        : `as "${clash.label || phone}"`;
  return (
    `The phone ${phone} is already connected ${where}, so it was not connected again. ` +
    'Each WhatsApp number can be connected once: remove it there first, or scan with another phone.'
  );
}

/** Rows whose webhook is up to date at the gateway, this process. */
const webhooksChecked = new Set<string>();

/**
 * A number connected by an earlier version gets what its webhook lacks
 * (events, attempts), once per process: from the health check, and for a
 * personal number also from the probe, which runs while its owner has
 * Settings open and would notice a missing mirror. Best-effort; a failure
 * is retried the next time.
 */
export async function ensureWebhook(
  rowId: string,
  creds: { apiKey: string; sessionId: string }
): Promise<void> {
  if (webhooksChecked.has(rowId)) return;
  try {
    await updateWebhook({ ...creds, timeoutMs: 5_000 });
    webhooksChecked.add(rowId);
  } catch (err) {
    console.warn('[openwa status] webhook update failed:', err);
  }
}

type ProbeAnswer = {
  status: number;
  body: Record<string, unknown>;
  throttled?: boolean;
};

function answer(
  body: Record<string, unknown>,
  status = 200,
  throttled = false
): ProbeAnswer {
  return throttled ? { status, body, throttled } : { status, body };
}

/**
 * How long one probe answers every caller for the same number. The
 * connect dialog polls every 3 s and Settings checks every OpenWA number
 * on load, so a few open tabs multiplied the reads until OpenWA's rate
 * limiter refused them (production: 10 of 86 status reads were 502s
 * carrying "ThrottlerException: Too Many Requests").
 */
export const OPENWA_PROBE_CACHE_MS = 2_500;

const probeCache = new Map<
  string,
  { at: number; answer: Promise<ProbeAnswer> }
>();

/** Tests only: forget every cached probe. */
export function resetOpenWAProbeCache(): void {
  probeCache.clear();
}

/**
 * The status route's answer for one OpenWA number, `{ status, qrCode?,
 * phone? }` in OpenWA's own words. Concurrent and back-to-back callers
 * for the same number within `OPENWA_PROBE_CACHE_MS` share one gateway
 * read (per process), except a `fresh` one: the connect dialog's
 * close-check removes a session it reads as not linked, so it reads the
 * gateway itself (and its answer then serves the others). A phone
 * scanned a moment before the dialog closed must not be logged out on
 * the poll's older "waiting for a scan".
 *
 * When OpenWA throttles the read, a 429 that every caller already reads
 * as "unknown, try again", never a 502, and never an older answer in its
 * place: a stale "ready" would show a phone that just dropped as
 * connected, and a stale "qr_ready" would let the close-check log out a
 * phone that had just linked.
 */
export async function probeOpenWANumber(
  db: SupabaseClient,
  accountId: string,
  row: OpenWARow,
  opts: { fresh?: boolean; now?: () => number; withoutQr?: boolean } = {}
): Promise<NextResponse> {
  const now = opts.now ?? Date.now;
  const key = `${accountId}:${row.id}`;
  const at = now();
  let entry = opts.fresh ? undefined : probeCache.get(key);
  if (!entry || at - entry.at >= OPENWA_PROBE_CACHE_MS) {
    entry = { at, answer: probeOnce(db, accountId, row) };
    probeCache.set(key, entry);
  }
  const result = await entry.answer;
  // Whoever holds the QR code links their own phone to the session: an
  // admin reading a staff member's personal number never gets it.
  const body = opts.withoutQr
    ? Object.fromEntries(
        Object.entries(result.body).filter(([k]) => k !== 'qrCode')
      )
    : result.body;
  if (result.throttled) {
    return NextResponse.json(body, {
      status: 429,
      headers: { 'Retry-After': '5' },
    });
  }
  return NextResponse.json(body, { status: result.status });
}

/**
 * The number follows the phone that is linked now (digits), written alone and
 * conditional on the one it replaces, so a concurrent write wins. A write that
 * fails is only logged: whoever looks next writes it.
 */
export async function storeLinkedPhone(
  db: SupabaseClient,
  row: { id: string; accountId: string; wabaId: string | null },
  phone: string
): Promise<void> {
  if (phone === (row.wabaId ?? '').replace(/\D/g, '')) return;
  let update = db
    .from('whatsapp_config')
    .update({ waba_id: phone })
    .eq('account_id', row.accountId)
    .eq('id', row.id);
  update = row.wabaId
    ? update.eq('waba_id', row.wabaId)
    : update.is('waba_id', null);
  const { error } = await update;
  if (error) console.error('[openwa status] number update failed:', error);
}

async function probeOnce(
  db: SupabaseClient,
  accountId: string,
  row: OpenWARow
): Promise<ProbeAnswer> {
  let creds: { apiKey: string; sessionId: string };
  try {
    creds = {
      apiKey: decrypt(row.access_token as string),
      sessionId: row.phone_number_id as string,
    };
  } catch {
    return answer(
      {
        error:
          'The stored OpenWA key cannot be read. Disconnect and reconnect.',
      },
      500
    );
  }

  try {
    const session = await getSession(creds);
    if (session.status === 'qr_ready') {
      // The QR can rotate between the two calls; a missing one just
      // waits for the next poll.
      const qr = await getQr(creds).catch(() => null);
      return answer({
        status: session.status,
        ...(qr?.qrCode ? { qrCode: qr.qrCode } : {}),
      });
    }
    if (session.status === 'ready') {
      // First link only: a number that is already linked is never torn
      // down here, and a failed read refuses nothing. It stamps nothing
      // either; the next poll asks again.
      if (row.connected_at == null && session.phone) {
        let refusal: string | null;
        try {
          refusal = await phoneAlreadyConnected(
            personalNumbersAdmin(),
            { id: row.id, accountId },
            session.phone
          );
        } catch (err) {
          console.error('[openwa status] same-phone check failed:', err);
          return answer(
            { error: 'The phone could not be checked. Try again shortly.' },
            503
          );
        }
        if (refusal) return await refuseFirstLink(db, accountId, row, refusal);
      }
      if (row.is_personal === true) await ensureWebhook(row.id, creds);
      if (row.connected_at == null) {
        const { error } = await db
          .from('whatsapp_config')
          .update({
            status: 'connected',
            waba_id: session.phone ?? row.waba_id,
            connected_at: new Date().toISOString(),
          })
          .eq('account_id', accountId)
          .eq('id', row.id)
          // The sweep may have stamped the first link a moment ago.
          .is('connected_at', null);
        if (error) console.error('[openwa status] update failed:', error);
      } else if (session.phone) {
        await storeLinkedPhone(
          db,
          { id: row.id, accountId, wabaId: row.waba_id },
          session.phone
        );
      }
      return answer({
        status: session.status,
        ...(session.phone ? { phone: session.phone } : {}),
      });
    }
    return answer({ status: session.status });
  } catch (err) {
    // OpenWA's own rate limiter (a ThrottlerException, or the pacing
    // governor) is "not now", not a broken gateway: no error log, and
    // the caller answers with the last known state when it has one.
    if (
      err instanceof OpenWAError &&
      (err.isPacingLimited || err.status === 429)
    ) {
      return answer(
        { error: 'The OpenWA gateway is busy. Try again shortly.' },
        429,
        true
      );
    }
    console.error('[openwa status] probe failed:', err);
    const status = err instanceof OpenWAError ? 502 : 500;
    return answer(
      { error: 'The OpenWA gateway did not answer. Try again shortly.' },
      status
    );
  }
}

/** The session states "Scan again" starts: no engine runs for them. */
const STARTABLE_STATUSES = new Set(['disconnected', 'failed']);

/**
 * "Scan again" stops and starts again any `qr_ready` session with no
 * phone, unless this process started it within this long, so the code
 * on screen comes from a fresh browser. On the production gateway (2026-12) three scans
 * of codes from sessions that had waited 13 minutes, 54 hours and 71
 * hours each ended in an immediate logout, while ten scans of codes from
 * sessions under 2.5 minutes old all linked.
 */
export const OPENWA_FRESH_QR_MS = 3 * 60_000;

/** How long a start may take that brings a saved login back. */
const LOGIN_START_MS = 60_000;

/**
 * Whether a number's session may hold a phone's login. Such a session is
 * never replaced. OpenWA keeps a linked session's phone until WhatsApp
 * logs it out, but it can link without learning the phone, and then the
 * CRM has no number for the row either (`waba_id`). And a number that
 * counts as connected is linked as far as anybody knows.
 */
function mayHoldLogin(row: OpenWARow, session: OpenWASession): boolean {
  return (
    session.phone !== null ||
    row.status === 'connected' ||
    (row.connected_at !== null && !row.waba_id)
  );
}

/**
 * A start, restart or replacement under way for a number, this process
 * only: `accountId:rowId` → when it began and how it ends.
 */
const startsUnderWay = new Map<string, { at: number; done: Promise<void> }>();

/**
 * "Scan again": make a number show a QR the phone can link to. Since
 * OpenWA 0.31 a stopped session waits until someone
 * starts it: after a gateway restart a logged-out phone stays
 * `disconnected` with no engine, and the dialog's poll alone waited
 * forever. After a live logout the gateway instead re-initialises the
 * session by itself and shows a QR for ever, one browser after another
 * (three numbers made 5,500 codes each over 54 hours), and a code from a
 * session that has waited is likely to fail. So a `qr_ready` session
 * with no phone is stopped and started again, unless this process
 * started it within `OPENWA_FRESH_QR_MS`: that code is fresh, and a
 * second person or a Retry must not restart it under the first.
 *
 * Starts a `disconnected` or `failed` session with the number's own
 * scoped key (OPERATOR, which stop and start require), and restarts a
 * `qr_ready` one whose `phone` is null. A start without a saved login
 * (`mayHoldLogin`) that shows no code in `OPENWA_START_TRY_MS` never will
 * (`openwa-start.ts`), and neither will an `initializing` session without
 * one that nobody here is starting: the number gets a new session instead
 * (`replaceSession`), as it does when the gateway fails to start the old
 * one. That needs the admin key; without one, and for a
 * session that may hold a login, the start has `LOGIN_START_MS` and
 * nothing is replaced. Every other session is answered
 * `{ started: false }` and neither stopped nor started: a linked
 * (`ready`) number, one on its way (`authenticating`, or `initializing`
 * with a login), and a `qr_ready` one that holds a phone.
 *
 * A restart records its start (`noteOpenWAStarted`) before the stop, so
 * a second press that reads `qr_ready` while the first is still stopping
 * or starting finds the code fresh and restarts nothing. Any other second
 * press waits for the first and answers as it does. A stop that
 * fails starts nothing. A stop or start that fails takes the record back
 * (`forgetOpenWAStarted`, only while it still holds this call's time),
 * so the dialog's Retry restarts again. A `disconnected` or `failed`
 * session is recorded once its start returns. OpenWA's 400 "Session is
 * already starting / started" from the start is fine: a start is under
 * way. Its 409 from the start launched nothing (a logout's credential
 * teardown still in flight, or a stop that raced the start); a 409 from
 * the stop or the start answers 409 so the dialog offers Retry. Its
 * other 400 ("Maximum concurrent sessions reached") is a failure.
 * Answers `{ started, status }`, the status as read before starting;
 * 502 with `code` `OPENWA_NO_CODE` when no session showed a code; other
 * gateway errors answer as the status probe does. With any of them
 * `leftover: true` when the gateway would not remove a session.
 *
 * Every call whose stored key can be read is recorded as a request for
 * this number's code (`openwa-wanted.ts`) before the gateway is read,
 * which keeps the parking sweep off it for a while.
 */
export async function startOpenWANumber(
  accountId: string,
  row: OpenWARow,
  opts: { now?: () => number } = {}
): Promise<NextResponse> {
  const clock = startClock(opts.now);
  const { now } = clock;
  /** False once a session that came to nothing, or the replaced one, stays. */
  let clean = true;
  let creds: { apiKey: string; sessionId: string };
  try {
    creds = {
      apiKey: decrypt(row.access_token as string),
      sessionId: row.phone_number_id as string,
    };
  } catch {
    return NextResponse.json(
      {
        error:
          'The stored OpenWA key cannot be read. Disconnect and reconnect.',
      },
      { status: 500 }
    );
  }

  try {
    noteOpenWAScanWanted(row.id, now());
    const session = await getSession({ ...creds, timeoutMs: clock.callMs() });
    const adminKey = mayHoldLogin(row, session) ? null : openwaAdminApiKey();
    const hanging = adminKey !== null && session.status === 'initializing';
    const restart = session.status === 'qr_ready';
    if (restart) {
      // Never stop a session that holds a phone: a stop marks it to stay
      // down until an explicit start, even across gateway restarts, so a
      // linked number whose start then failed would stay down. Without a
      // phone, a code on show means that WhatsApp logged it out.
      if (session.phone !== null) {
        return NextResponse.json({ started: false, status: session.status });
      }
      const startedAt = openwaStartedAt(row.id);
      if (startedAt !== undefined && now() - startedAt < OPENWA_FRESH_QR_MS) {
        return NextResponse.json({ started: false, status: session.status });
      }
    } else if (!hanging && !STARTABLE_STATUSES.has(session.status)) {
      return NextResponse.json({ started: false, status: session.status });
    }

    const key = `${accountId}:${row.id}`;
    const first = startsUnderWay.get(key);
    if (first && now() - first.at < OPENWA_FRESH_QR_MS) {
      await first.done;
      return NextResponse.json({ started: true, status: session.status });
    }

    // Recorded before the stop, with no await since the freshness check
    // above: a second press that reads `qr_ready` meanwhile finds the
    // code fresh and does not stop this call's start.
    const restartedAt = restart ? now() : undefined;
    if (restartedAt !== undefined) noteOpenWAStarted(row.id, restartedAt);
    const replace = (admin: string) =>
      replaceSession(accountId, row.id, creds.sessionId, {
        adminKey: admin,
        clock,
        onLeftover: () => {
          clean = false;
        },
      });
    const start = async (): Promise<void> => {
      if (adminKey !== null && hanging) return replace(adminKey);
      // A stop that fails throws past the start: nothing is started on a
      // session that may still be running its old browser.
      if (restart) {
        await stopSession({ ...creds, timeoutMs: clock.callMs() });
      }
      try {
        // A saved login can take longer to come back than a code does.
        if (adminKey === null) {
          const left = clock.deadline - now();
          return await startSession({
            ...creds,
            timeoutMs: Math.min(left, LOGIN_START_MS),
          });
        }
        const shown = await startShowsCode({
          ...creds,
          timeoutMs: OPENWA_START_TRY_MS,
          clock,
        });
        if (shown) return;
      } catch (err) {
        if (isOpenWAStartUnderWay(err)) return;
        if (adminKey === null || !isOpenWAStartFailure(err)) throw err;
      }
      return replace(adminKey);
    };
    const mine = { at: now(), done: start() };
    startsUnderWay.set(key, mine);
    try {
      await mine.done;
      if (!restart) noteOpenWAStarted(row.id, now());
    } catch (err) {
      // Nothing was started: the dialog's Retry must restart again.
      if (restartedAt !== undefined) forgetOpenWAStarted(row.id, restartedAt);
      throw err;
    } finally {
      if (startsUnderWay.get(key) === mine) startsUnderWay.delete(key);
      // The next poll reads the starting session, not the cached stop.
      probeCache.delete(key);
    }
    return NextResponse.json({
      started: true,
      status: session.status,
      leftover: leftoverFlag(clean),
    });
  } catch (err) {
    const leftover = leftoverFlag(clean);
    if (
      err instanceof OpenWAError &&
      (err.isPacingLimited || err.status === 429)
    ) {
      return NextResponse.json(
        { error: 'The OpenWA gateway is busy. Try again shortly.', leftover },
        { status: 429, headers: { 'Retry-After': '5' } }
      );
    }
    if (err instanceof OpenWAError && err.status === 409) {
      return NextResponse.json(
        {
          error:
            'This number is still being logged out. Try again in a few seconds.',
          leftover,
        },
        { status: 409, headers: { 'Retry-After': '5' } }
      );
    }
    console.error('[openwa start] start failed:', err);
    const noCode = err instanceof OpenWANoCodeError;
    return NextResponse.json(
      {
        error: noCode
          ? NO_CODE_TEXT
          : 'The OpenWA gateway did not answer. Try again shortly.',
        ...(noCode ? { code: OPENWA_NO_CODE } : {}),
        leftover,
      },
      { status: noCode || err instanceof OpenWAError ? 502 : 500 }
    );
  }
}

/**
 * Give a number another gateway session, because the one it has can never
 * show a code (`openwa-start.ts`). The row stays, and with it the
 * number's chats, routes and access: only the session, its key and its
 * webhook secret change, in one write, and only while the row still names
 * the session that hangs. Until that write the old session is the
 * number, so it goes after it.
 */
async function replaceSession(
  accountId: string,
  rowId: string,
  hungSessionId: string,
  args: {
    adminKey: string;
    clock: StartClock;
    /** Something on the gateway could not be removed. */
    onLeftover: () => void;
  }
): Promise<void> {
  const { adminKey, clock, onLeftover } = args;
  console.warn(`[openwa start] ${rowId}: no code; opening a new session`);
  const opened = await openFreshSession({ adminKey, clock });
  if (!opened.ok) {
    if (!opened.clean) onLeftover();
    throw opened.error;
  }
  const fresh = opened.session;
  const remove = async (sessionId: string, keyId: string | null) => {
    if (!(await undoGatewaySide(adminKey, sessionId, keyId, clock))) {
      onLeftover();
    }
  };
  const drop = () => remove(fresh.sessionId, fresh.keyId);

  // Never take a phone's login away: a code that came late may have been
  // scanned meanwhile.
  try {
    const hung = await getSession({
      apiKey: adminKey,
      sessionId: hungSessionId,
      timeoutMs: clock.callMs(),
    });
    if (hung.phone !== null || mayBeLinkedStatus(hung.status)) {
      await drop();
      return;
    }
  } catch (err) {
    await drop();
    throw err;
  }

  const rows = () => personalNumbersAdmin().from('whatsapp_config');
  const { data, error } = await rows()
    .update({
      phone_number_id: fresh.sessionId,
      access_token: encrypt(fresh.apiKey),
      verify_token: encrypt(fresh.secret),
    })
    .eq('account_id', accountId)
    .eq('id', rowId)
    .eq('provider', 'openwa')
    .eq('phone_number_id', hungSessionId)
    .select('id');
  if (error) {
    // The write may have gone through with its answer lost. A row that
    // names a session we then delete could never be scanned again.
    const { data: saved, error: unread } = await rows()
      .select('phone_number_id')
      .eq('account_id', accountId)
      .eq('id', rowId)
      .maybeSingle();
    if (unread || saved?.phone_number_id !== fresh.sessionId) {
      // Unread, the row may name either one: neither is removed.
      if (unread) onLeftover();
      else await drop();
      throw new Error(`whatsapp_config update failed: ${error.message}`);
    }
  } else if (!data?.length) {
    await drop();
    throw new Error('the number was changed or removed meanwhile');
  }
  await remove(hungSessionId, null);
}

/**
 * Undo a link the same-phone guard refused: the session and the row go
 * the way "Disconnect" removes them. `force`: what waits for this row is
 * the other number's mail, which arrives there too.
 */
async function refuseFirstLink(
  db: SupabaseClient,
  accountId: string,
  row: OpenWARow,
  refusal: string
): Promise<ProbeAnswer> {
  console.warn(`[openwa status] ${row.id}: first link refused, same phone`);
  const res = await disconnectOpenWANumber(db, accountId, row, { force: true });
  if (!res.ok) {
    return answer(
      { error: 'The number could not be removed. Try again shortly.' },
      500
    );
  }
  const { gatewayCleanup } = (await res.json()) as { gatewayCleanup?: string };
  return answer(
    {
      error:
        gatewayCleanup === 'incomplete'
          ? `${refusal} Part of it may be left on the OpenWA gateway; an admin can remove it from the OpenWA dashboard.`
          : refusal,
      code: PHONE_ALREADY_CONNECTED,
    },
    409
  );
}

/**
 * Disconnect a number. The gateway side is best effort, each step
 * logged: unlink the phone, delete the session, revoke its scoped key.
 * Then the row goes the way the Whapi DELETE removes a number: its
 * routes and allocations cascade, its chat history stays (`channel_id`
 * goes NULL), and if it was the primary the oldest remaining shared
 * number is promoted.
 *
 * Without OPENWA_API_KEY the row is still removed, so an install that
 * dropped OpenWA can clean up; the gateway side is then left alone.
 *
 * Unless `force`, customer messages still waiting in the inbox (264)
 * make it answer 409 `messages_waiting` before anything is touched;
 * offboarding passes `force` (it must cut access at once) and logs the
 * count itself.
 *
 * Answers `{ ok: true, gatewayCleanup }`. The row goes either way, but
 * when the gateway could not be reached (or there is no admin key) the
 * session may still be running a browser with a working key, and only
 * an admin can finish the job in the OpenWA dashboard: 'incomplete' is
 * how the screen knows to say so.
 */
export async function disconnectOpenWANumber(
  db: SupabaseClient,
  accountId: string,
  row: Pick<OpenWARow, 'id' | 'phone_number_id'>,
  opts: { force: boolean }
): Promise<NextResponse> {
  if (!opts.force) {
    const waiting = await waitingMessages(personalNumbersAdmin, [row.id]);
    if (waiting > 0) return messagesWaitingResponse(waiting);
  }
  const adminKey = openwaAdminApiKey();
  const teardown = async (sessionId: string): Promise<boolean> =>
    adminKey !== null &&
    (await teardownOpenWASession({
      adminKey,
      sessionId,
      logPrefix: '[openwa disconnect]',
    }));
  // No session id means nothing was ever created on the gateway (the
  // create failed before it stored one): there is nothing to finish.
  let clean = !row.phone_number_id || (await teardown(row.phone_number_id));

  const { data: deleted, error: deleteError } = await db
    .from('whatsapp_config')
    .delete()
    .eq('account_id', accountId)
    .eq('id', row.id)
    .select('phone_number_id');
  if (deleteError) {
    console.error('[openwa disconnect] delete row failed:', deleteError);
    return NextResponse.json(
      { error: 'Failed to delete configuration' },
      { status: 500 }
    );
  }
  // "Scan again" may have put another session under the number while the
  // one above was being removed (`replaceSession`): that one goes too.
  const last = deleted?.[0]?.phone_number_id as string | null | undefined;
  if (last && last !== row.phone_number_id) {
    clean = (await teardown(last)) && clean;
  }

  await promoteOldestToPrimary(db, accountId);

  return NextResponse.json({
    ok: true,
    gatewayCleanup: clean ? 'complete' : 'incomplete',
  });
}
