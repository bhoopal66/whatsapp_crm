// ============================================================
// OpenWA session teardown, and the sweep for abandoned connects.
//
// Every OpenWA session runs a headless Chromium on the gateway host
// (300-500 MB each, on a small server), plus an operator key that can
// drive it. So a session the CRM no longer has a row for is not
// harmless: it is memory spent for nothing and a working key nobody
// will revoke. Both the Disconnect route and the sweep go through
// `teardownOpenWASession`, which says whether the gateway side is really
// gone, so neither has to guess.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  OpenWAError,
  deleteSession,
  findScopedKeyIds,
  OPENWA_SESSION_LIST_LIMIT,
  type OpenWASession,
  getSession,
  isOpenWAStartUnderWay,
  listSessions,
  logoutSession,
  openwaAdminApiKey,
  revokeKey,
  startSession,
  stopSession,
} from './openwa-api';
import {
  noteOpenWAStarted,
  openwaScanWanted,
  openwaStartedAt,
} from './openwa-wanted';
import { promoteOldestToPrimary } from './personal-numbers';
import { waitingMessages } from './waiting-messages';

/**
 * A connect left unlinked this long is abandoned. Well past the dialog's
 * own 5-minute give-up, so a dialog still open (or its late-link check
 * on close) is never raced.
 */
export const OPENWA_ABANDONED_AFTER_MS = 30 * 60_000;

/**
 * How long a never-connected session may sit in a state that does not
 * say whether a phone is linked (`created`, `initializing`,
 * `authenticating`, `disconnected`, or a word this build doesn't know)
 * before the sweep stops waiting for it. A gateway restoring a saved
 * login after a restart reports `initializing`, and a linked phone
 * reconnecting reports `disconnected`, so those are never torn down on
 * one look. A real link is seen as `ready` by some probe within a day
 * (the health sweep looks every 5 minutes), so a session still unsure
 * after that is an abandoned one whose browser would otherwise run
 * for ever.
 */
export const OPENWA_UNSURE_GIVE_UP_MS = 24 * 60 * 60_000;

/** Statuses that say for certain no phone is linked to the session. */
const DEFINITELY_UNLINKED = new Set(['qr_ready', 'failed', 'action_required']);

/**
 * At most this many rows per sweep: a teardown is three or more gateway
 * calls, and the sweep shares the health tick's 60 s. The rest wait for
 * the next tick, five minutes later.
 *
 * Rows are taken least recently touched first (`updated_at`, which the
 * `set_updated_at` trigger stamps on every write), and a row the sweep
 * keeps is touched. So three rows whose teardown always fails go to the
 * back of the queue instead of holding the front forever.
 */
const SWEEP_LIMIT = 3;

/**
 * Log the phone out, delete the session and revoke its scoped keys.
 * Returns true only when the session and every key are known gone; never
 * throws. Logout is best effort (a session that never started answers
 * 400, and deleting the session ends it anyway); a 404 on the delete
 * means it was already gone.
 */
export async function teardownOpenWASession(args: {
  adminKey: string;
  sessionId: string;
  logPrefix: string;
}): Promise<boolean> {
  const { adminKey, sessionId, logPrefix } = args;
  let complete = true;

  // Logout first: deleting a linked session leaves the "linked device"
  // on the phone.
  await logoutSession({ adminKey, sessionId }).catch((e) =>
    console.warn(`${logPrefix} logout failed:`, errText(e))
  );
  try {
    await deleteSession({ adminKey, sessionId });
  } catch (e) {
    if (!(e instanceof OpenWAError && e.status === 404)) {
      complete = false;
      console.error(`${logPrefix} delete session failed:`, errText(e));
    }
  }
  let keyIds: string[] = [];
  try {
    keyIds = await findScopedKeyIds({ adminKey, sessionId });
  } catch (e) {
    complete = false;
    console.error(`${logPrefix} key lookup failed:`, errText(e));
  }
  for (const keyId of keyIds) {
    try {
      await revokeKey({ adminKey, keyId });
    } catch (e) {
      complete = false;
      console.error(`${logPrefix} revoke key failed:`, errText(e));
    }
  }
  return complete;
}

export interface AbandonedSweepSummary {
  found: number;
  removed: number;
  failed: number;
  /** Found linked after all: stamped connected, kept. */
  linked: number;
  /** Mid-link, or the gateway could not say: left for the next sweep. */
  kept: number;
}

/**
 * Remove OpenWA numbers whose connect was abandoned: never linked
 * (`connected_at IS NULL`) and created over 30 minutes ago, typically a
 * tab closed while the QR was showing. The row goes only after the
 * gateway side is confirmed gone; otherwise the next sweep retries,
 * because a row deleted first would leave nothing pointing at a still
 * running engine. A number that was ever connected is never touched.
 *
 * The gateway is asked first, because a teardown logs the phone out: a
 * phone that did link while nobody stamped it (the status route's write
 * failed, the health probes were inconclusive) is stamped connected
 * here, number and all, with no alert, exactly as a first link. A
 * session in a state that does not rule a link out (mid-link, starting
 * or restoring after a gateway restart, reconnecting), or one the
 * gateway could not report on, is left for the next sweep, for up to a
 * day. Only a definite not-linked answer (`qr_ready`, `failed`,
 * `action_required`), or a session the gateway no longer has (404), is
 * torn down.
 *
 * Service-role client (it reads every account). Skipped when
 * OPENWA_API_KEY is unset: without the admin key nothing can be torn
 * down, and deleting rows alone is exactly the orphaning this avoids.
 */
export async function sweepAbandonedOpenWASessions(
  admin: SupabaseClient,
  deps: { now?: () => Date } = {}
): Promise<AbandonedSweepSummary> {
  const summary: AbandonedSweepSummary = {
    found: 0,
    removed: 0,
    failed: 0,
    linked: 0,
    kept: 0,
  };
  const adminKey = openwaAdminApiKey();
  if (!adminKey) return summary;

  const now = deps.now ? deps.now() : new Date();
  const cutoff = new Date(
    now.getTime() - OPENWA_ABANDONED_AFTER_MS
  ).toISOString();
  const { data, error } = await admin
    .from('whatsapp_config')
    .select('id, account_id, phone_number_id, created_at')
    .eq('provider', 'openwa')
    .is('connected_at', null)
    .lt('created_at', cutoff)
    .order('updated_at', { ascending: true, nullsFirst: true })
    .order('created_at', { ascending: true })
    .limit(SWEEP_LIMIT);
  if (error) {
    console.error('[openwa sweep] could not list abandoned connects:', error);
    return summary;
  }

  for (const row of (data ?? []) as Array<{
    id: string;
    account_id: string;
    phone_number_id: string | null;
    created_at?: string | null;
  }>) {
    summary.found++;
    const tag = `[openwa sweep] ${row.id} (account ${row.account_id})`;
    // Customer messages still waiting (264) would go with the row: leave
    // it for the next run, once they are processed.
    if ((await waitingMessages(admin, [row.id])) > 0) {
      summary.kept++;
      console.warn(`${tag}: customer messages still waiting; kept`);
      await touch(admin, row, tag);
      continue;
    }
    if (row.phone_number_id) {
      const sessionId = row.phone_number_id;
      const created = row.created_at ? Date.parse(row.created_at) : NaN;
      const ageMs = Number.isFinite(created) ? now.getTime() - created : null;
      const check = await checkSession(adminKey, sessionId, tag, ageMs);
      if (check.kind === 'linked') {
        if (await stampFirstLink(admin, row, check.phone, now, tag)) {
          summary.linked++;
        } else {
          summary.failed++;
        }
        continue;
      }
      if (check.kind === 'unsure') {
        summary.kept++;
        await touch(admin, row, tag);
        continue;
      }
      const gone = await teardownOpenWASession({
        adminKey,
        sessionId,
        logPrefix: tag,
      });
      if (!gone) {
        summary.failed++;
        console.warn(`${tag}: gateway cleanup incomplete; row kept for retry`);
        await touch(admin, row, tag);
        continue;
      }
    }
    // Still never connected: a phone that linked since the list was
    // read keeps its row (its session is gone, so it shows not live). And
    // still naming the session just removed: "Scan again" may have put
    // another under the number meanwhile, which the next sweep looks at.
    const own = admin
      .from('whatsapp_config')
      .delete()
      .eq('id', row.id)
      .eq('account_id', row.account_id)
      .eq('provider', 'openwa')
      .is('connected_at', null);
    const { data: deleted, error: deleteError } = await (
      row.phone_number_id === null
        ? own.is('phone_number_id', null)
        : own.eq('phone_number_id', row.phone_number_id)
    ).select('id');
    if (deleteError) {
      summary.failed++;
      console.error(`${tag}: row delete failed:`, deleteError.message);
      continue;
    }
    if (deleted && deleted.length > 0) {
      summary.removed++;
      console.log(`${tag}: abandoned connect removed`);
      // It may have been the default (the first number is inserted so).
      await promoteOldestToPrimary(admin, row.account_id);
    }
  }
  return summary;
}

/**
 * How long a once-linked number may wait for a scan, with nobody asking
 * for its code, before the parking sweep stops its browser. It counts
 * from the later of the last "Scan again" and the first time this
 * process saw its session waiting, so after an app restart or a logout a
 * person always has at least this long.
 */
export const OPENWA_PARK_AFTER_MS = 10 * 60_000;

/**
 * Sessions read again per tick, each followed by at most one stop. Each
 * costs that read (5 s timeout), a stop (10 s) and, when a "Scan again"
 * races it, a start (20 s), so a tick whose gateway hangs can spend 5 s
 * on the list and up to 105 s here: more than the health tick's 60 s.
 * The cap only bounds that, and it counts the reads, not the stops, so
 * a gateway that stops answering after the list costs three timeouts and
 * not one for every due number. The rest wait for the next tick, five
 * minutes later, longest-waiting first.
 */
const PARK_LIMIT = 3;

/** Session ids per row query (`.in()` puts them in the URL). */
const PARK_ROW_CHUNK = 50;

/**
 * Gateway session id → when this process first saw that session waiting
 * for a scan with no phone (ms). Keyed by session, not by row: the
 * gateway's list decides who is waiting, and the CRM is read only for the
 * sessions that are due.
 */
const parkSeenSince = new Map<string, number>();

/**
 * The states a session with no linked phone keeps going round in after
 * WhatsApp logged the phone out: a QR shown for ever (`qr_ready`), or a
 * start that keeps failing and is retried for ever (`initializing` for
 * about 2 minutes, then `disconnected`/`failed`). Never `authenticating`
 * (someone has just scanned) and never `ready`.
 */
const PARKABLE = new Set(['qr_ready', 'initializing']);

/** A phone is being linked, or is linked: the wait for a scan is over. */
const LINKING = new Set(['authenticating', 'ready']);

export interface ParkSummary {
  /** Sessions the list showed waiting for a scan with no phone. */
  checked: number;
  parked: number;
  kept: number;
  failed: number;
}

interface ParkRow {
  id: string;
  account_id: string;
  phone_number_id: string | null;
}

/**
 * Stop the browser of a once-linked OpenWA number that nobody is
 * scanning. After a live logout the gateway re-initialises the session
 * by itself and shows a QR for ever: on production three numbers each
 * made 5,500 codes over 54 hours, a Chrome each, until a restart. A
 * stopped session reads `disconnected` and stays down until "Scan again"
 * starts it, which then shows a fresh code.
 *
 * The gateway is listed once (admin key). A session holding no phone
 * (`phone` null: the gateway clears it when WhatsApp logs the phone out,
 * and keeps it for a linked number even while that one restarts) in a
 * `PARKABLE` state is waiting; this process notes when it first saw it
 * so. That wait runs on through the gateway's own retries (`disconnected`,
 * `failed`), and is forgotten when the session shows a phone or a
 * `LINKING` state, when it is stopped, or when it is missing from a list
 * that is not full. Once a session has waited `OPENWA_PARK_AFTER_MS`, the
 * CRM is read for its row: only a row that was linked before
 * (`connected_at` set; never-linked ones belong to
 * `sweepAbandonedOpenWASessions`) and that the CRM already reads as
 * `disconnected`. A due session with no such row is left alone and its
 * wait runs on.
 *
 * Due sessions are taken longest-waiting first, and at most `PARK_LIMIT`
 * of them are read again in one tick. One is stopped only if nobody
 * pressed "Scan again" for its row in the last `OPENWA_PARK_AFTER_MS`
 * and that read, made just before the stop, still shows no phone in a
 * `PARKABLE` state. A "Scan again" that arrives while the stop is in
 * flight starts the session again (whether the stop finished or threw),
 * so that person still gets a code. A stop that throws otherwise counts
 * as failed and its wait starts again.
 *
 * One sweep runs at a time: a call that overlaps a running sweep gets
 * that sweep's answer.
 *
 * Admin key only; nothing is decrypted. Logs name our row and account,
 * never a phone number, a gateway session id or the gateway's own error
 * text (`errBrief`). Never throws, and `checked` is always
 * `parked + kept + failed`.
 */
export function parkIdleOpenWASessions(
  admin: SupabaseClient,
  deps: ParkDeps = {}
): Promise<ParkSummary> {
  // Two health checks can overlap (the health cron and the automations
  // cron each run one), and a second sweep's stop could land on the code
  // the first had just restarted for a person.
  if (parkInFlight) return parkInFlight;
  const run = parkOnce(admin, deps).finally(() => {
    parkInFlight = null;
  });
  parkInFlight = run;
  return run;
}

/** The sweep in flight, if any (`parkIdleOpenWASessions`). */
let parkInFlight: Promise<ParkSummary> | null = null;

interface ParkDeps {
  now?: () => Date;
  /** Row id → last "Scan again" (ms); `openwa-wanted.ts`. */
  wanted?: Map<string, number>;
  /** Gateway session id → first seen waiting with no phone (ms). */
  seenSince?: Map<string, number>;
}

/** One sweep, as `parkIdleOpenWASessions` describes it. */
async function parkOnce(
  admin: SupabaseClient,
  deps: ParkDeps
): Promise<ParkSummary> {
  const summary: ParkSummary = { checked: 0, parked: 0, kept: 0, failed: 0 };
  const adminKey = openwaAdminApiKey();
  if (!adminKey) return summary;
  const now = deps.now ?? (() => new Date());
  const wanted = deps.wanted ?? openwaScanWanted;
  const seenSince = deps.seenSince ?? parkSeenSince;

  try {
    let sessions: OpenWASession[];
    try {
      sessions = await listSessions({ apiKey: adminKey, timeoutMs: 5_000 });
    } catch (e) {
      console.warn('[openwa park] could not list sessions:', errBrief(e));
      return summary;
    }
    const at = now().getTime();

    const listed = new Set<string>();
    const waiting: string[] = [];
    for (const session of sessions) {
      if (!session.id) continue;
      listed.add(session.id);
      // A phone on the session means a linked number, and `ready` or
      // `authenticating` one that is linking: the wait is over.
      if (session.phone !== null || LINKING.has(session.status)) {
        seenSince.delete(session.id);
      } else if (PARKABLE.has(session.status)) {
        waiting.push(session.id);
      }
      // Between two of the gateway's own retries (`disconnected`,
      // `failed`) there is no browser to stop, but the wait goes on: a
      // start that keeps failing reads `initializing` for 2 minutes in
      // about 7, so a wait that began again at each of these readings
      // would never reach `OPENWA_PARK_AFTER_MS`.
    }
    // A full list may leave sessions out, so it proves nothing gone.
    if (sessions.length < OPENWA_SESSION_LIST_LIMIT) {
      for (const id of [...seenSince.keys()]) {
        if (!listed.has(id)) seenSince.delete(id);
      }
    }

    summary.checked = waiting.length;
    const due: Array<{ sessionId: string; since: number }> = [];
    for (const sessionId of waiting) {
      const since = seenSince.get(sessionId);
      if (since === undefined) {
        seenSince.set(sessionId, at);
        summary.kept++;
      } else if (at - since < OPENWA_PARK_AFTER_MS) {
        summary.kept++;
      } else {
        due.push({ sessionId, since });
      }
    }
    if (due.length === 0) return summary;
    due.sort((a, b) => a.since - b.since);

    const rows = new Map<string, ParkRow>();
    for (let i = 0; i < due.length; i += PARK_ROW_CHUNK) {
      const ids = due.slice(i, i + PARK_ROW_CHUNK).map((d) => d.sessionId);
      const { data, error } = await admin
        .from('whatsapp_config')
        .select('id, account_id, phone_number_id')
        .eq('provider', 'openwa')
        .not('connected_at', 'is', null)
        .eq('status', 'disconnected')
        .in('phone_number_id', ids);
      if (error) {
        console.error('[openwa park] could not read numbers:', error.message);
        summary.kept += due.length;
        return summary;
      }
      for (const row of (data ?? []) as ParkRow[]) {
        if (row.phone_number_id) rows.set(row.phone_number_id, row);
      }
    }

    let attempts = 0;
    for (const { sessionId, since } of due) {
      const row = rows.get(sessionId);
      // Never linked (the abandoned sweep's), unknown to the CRM, or not
      // yet marked `disconnected` by the health check: the wait runs on.
      if (!row) {
        summary.kept++;
        continue;
      }
      const tag = `[openwa park] ${row.id} (account ${row.account_id})`;
      const askedAt = wanted.get(row.id);
      const askedRecently = (t: number | undefined) =>
        t !== undefined && t > at - OPENWA_PARK_AFTER_MS;
      if (askedRecently(askedAt) || attempts >= PARK_LIMIT) {
        summary.kept++;
        continue;
      }
      attempts++;
      // Read again just before the stop: a phone linked since the list
      // was read must never be stopped.
      let session: OpenWASession;
      try {
        session = await getSession({
          apiKey: adminKey,
          sessionId,
          timeoutMs: 5_000,
        });
      } catch (e) {
        summary.kept++;
        console.warn(`${tag}: session check failed; kept:`, errBrief(e));
        continue;
      }
      if (session.phone !== null || LINKING.has(session.status)) {
        seenSince.delete(sessionId);
        summary.kept++;
        continue;
      }
      if (!PARKABLE.has(session.status)) {
        summary.kept++;
        continue;
      }

      let stopError: unknown = null;
      let stopped = false;
      try {
        await stopSession({ apiKey: adminKey, sessionId, timeoutMs: 10_000 });
        stopped = true;
      } catch (e) {
        stopError = e;
      }
      // "Scan again" pressed while the stop was in flight: that person is
      // waiting for a code, so the session starts again. After a stop that
      // threw too, since the gateway may still finish that stop.
      if (askedRecently(wanted.get(row.id))) {
        try {
          await startSession({
            apiKey: adminKey,
            sessionId,
            timeoutMs: 20_000,
          });
        } catch (e) {
          if (!isOpenWAStartUnderWay(e)) {
            console.error(
              `${tag}: restart after a raced stop failed:`,
              errBrief(e)
            );
          }
        }
        // So that person's next Retry does not restart a code just shown.
        // Never an older time over one their own press recorded meanwhile.
        noteOpenWAStarted(
          row.id,
          Math.max(now().getTime(), openwaStartedAt(row.id) ?? 0)
        );
        seenSince.delete(sessionId);
        summary.kept++;
        continue;
      }
      if (!stopped) {
        summary.failed++;
        console.error(`${tag}: stop failed:`, errBrief(stopError));
        // The wait starts again, so a stop that keeps failing does not
        // take one of the tick's places every time.
        seenSince.set(sessionId, now().getTime());
        continue;
      }
      seenSince.delete(sessionId);
      summary.parked++;
      console.log(
        `${tag}: stopped, nobody asked for its code for ${Math.round(
          (at - Math.max(since, askedAt ?? 0)) / 60_000
        )} min`
      );
    }
  } catch (e) {
    console.error('[openwa park] failed:', errText(e));
    // Whatever was not decided is kept.
    summary.kept = summary.checked - summary.parked - summary.failed;
  }
  return summary;
}

type SessionCheck =
  | { kind: 'linked'; phone: string | null }
  | { kind: 'unlinked' }
  | { kind: 'unsure' };

/**
 * Ask the gateway (admin key) whether the session linked after all.
 * `ageMs` is the row's age (null when unknown): it decides only when an
 * unsure state has lasted long enough to give up on (see
 * OPENWA_UNSURE_GIVE_UP_MS).
 */
async function checkSession(
  adminKey: string,
  sessionId: string,
  tag: string,
  ageMs: number | null
): Promise<SessionCheck> {
  try {
    const session = await getSession({ apiKey: adminKey, sessionId });
    if (session.status === 'ready') {
      return { kind: 'linked', phone: session.phone };
    }
    if (DEFINITELY_UNLINKED.has(session.status)) return { kind: 'unlinked' };
    if (ageMs !== null && ageMs >= OPENWA_UNSURE_GIVE_UP_MS) {
      console.log(
        `${tag}: still ${session.status} a day after connecting; removed`
      );
      return { kind: 'unlinked' };
    }
    console.log(`${tag}: ${session.status}, not known to be unlinked; kept`);
    return { kind: 'unsure' };
  } catch (e) {
    // The session is gone from the gateway: nothing can be linked, but
    // its scoped key may remain, so the teardown still runs.
    if (e instanceof OpenWAError && e.isSessionNotFound) {
      return { kind: 'unlinked' };
    }
    console.warn(`${tag}: session check failed; kept:`, errText(e));
    return { kind: 'unsure' };
  }
}

/**
 * Stamp a first link the way the status route would: connected, the
 * number, `connected_at`, and no alert (it was never up before). Only
 * while still never connected, so it never overwrites the route's own
 * write. True when the row is now linked (by us or by that write).
 */
async function stampFirstLink(
  admin: SupabaseClient,
  row: { id: string; account_id: string },
  phone: string | null,
  now: Date,
  tag: string
): Promise<boolean> {
  const patch: Record<string, unknown> = {
    status: 'connected',
    connected_at: now.toISOString(),
  };
  if (phone) patch.waba_id = phone;
  const { error } = await admin
    .from('whatsapp_config')
    .update(patch)
    .eq('id', row.id)
    .eq('account_id', row.account_id)
    .eq('provider', 'openwa')
    .is('connected_at', null);
  if (error) {
    console.error(`${tag}: first-link stamp failed:`, error.message);
    await touch(admin, row, tag);
    return false;
  }
  console.log(`${tag}: linked after all; stamped connected, no alert`);
  return true;
}

/**
 * Move a kept row to the back of the sweep's queue. The update itself is
 * the point: `set_updated_at` stamps `updated_at` on it. Best effort.
 */
async function touch(
  admin: SupabaseClient,
  row: { id: string; account_id: string },
  tag: string
): Promise<void> {
  const { error } = await admin
    .from('whatsapp_config')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', row.id)
    .eq('account_id', row.account_id)
    .is('connected_at', null);
  if (error) console.error(`${tag}: requeue failed:`, error.message);
}

/**
 * A gateway error for a log line, without its text: OpenWA's own message
 * can quote the session id, which the parking sweep's logs leave out.
 */
function errBrief(e: unknown): string {
  if (!(e instanceof OpenWAError)) return e instanceof Error ? e.name : 'error';
  const cause = e.cause instanceof Error ? ` (${e.cause.name})` : '';
  return `OpenWA ${e.status}${e.code ? ` ${e.code}` : ''}${cause}`;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
