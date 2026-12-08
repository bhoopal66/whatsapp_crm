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
  getSession,
  isOpenWAStartUnderWay,
  logoutSession,
  openwaAdminApiKey,
  revokeKey,
  startSession,
  stopSession,
} from './openwa-api';
import { openwaScanWanted } from './openwa-wanted';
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
    // read keeps its row (its session is gone, so it shows not live).
    const { data: deleted, error: deleteError } = await admin
      .from('whatsapp_config')
      .delete()
      .eq('id', row.id)
      .eq('account_id', row.account_id)
      .eq('provider', 'openwa')
      .is('connected_at', null)
      .select('id');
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
 * process saw it waiting, so after an app restart or a logout a person
 * always has at least this long.
 */
export const OPENWA_PARK_AFTER_MS = 10 * 60_000;

/** Rows read per tick; least recently touched first. */
const PARK_SCAN_LIMIT = 20;

/** Stops per tick: each is a gateway call inside the health tick's 60 s. */
const PARK_LIMIT = 3;

/** Row id → when this process first saw it waiting with no phone (ms). */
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
  checked: number;
  parked: number;
  kept: number;
  failed: number;
}

/**
 * Stop the browser of a once-linked OpenWA number that nobody is
 * scanning. After a live logout the gateway re-initialises the session
 * by itself and shows a QR for ever: on production three numbers each
 * made 5,500 codes over 54 hours, a Chrome each, until a restart. A
 * stopped session reads `disconnected` and stays down until "Scan again"
 * starts it, which then shows a fresh code.
 *
 * Only rows that were linked before (`connected_at` set; never-linked
 * ones belong to `sweepAbandonedOpenWASessions`) and that the CRM
 * already reads as `disconnected`. The gateway is read again for each
 * one, and only a session holding no phone (`phone` null: the gateway
 * clears it when WhatsApp logs the phone out, and keeps it for a linked
 * number even while that one restarts) in a `PARKABLE` state is
 * stopped, and only once nobody pressed "Scan again" for it, and this
 * process first saw it so, `OPENWA_PARK_AFTER_MS` ago. That wait runs on
 * through the gateway's own retries and ends when a phone links, when
 * the session is stopped or when the number leaves the list. A "Scan again"
 * that arrives while the stop is in flight starts the session again, so
 * that person still gets a code.
 *
 * Admin key only; nothing is decrypted. Never throws.
 */
export async function parkIdleOpenWASessions(
  admin: SupabaseClient,
  deps: {
    now?: () => Date;
    /** Row id → last "Scan again" (ms); `openwa-wanted.ts`. */
    wanted?: Map<string, number>;
    /** Row id → first seen waiting with no phone (ms). */
    seenSince?: Map<string, number>;
  } = {}
): Promise<ParkSummary> {
  const summary: ParkSummary = { checked: 0, parked: 0, kept: 0, failed: 0 };
  const adminKey = openwaAdminApiKey();
  if (!adminKey) return summary;
  const now = deps.now ?? (() => new Date());
  const wanted = deps.wanted ?? openwaScanWanted;
  const seenSince = deps.seenSince ?? parkSeenSince;

  try {
    const { data, error } = await admin
      .from('whatsapp_config')
      .select('id, account_id, phone_number_id')
      .eq('provider', 'openwa')
      .not('connected_at', 'is', null)
      .eq('status', 'disconnected')
      .not('phone_number_id', 'is', null)
      .order('updated_at', { ascending: true, nullsFirst: true })
      .limit(PARK_SCAN_LIMIT);
    if (error) {
      console.error('[openwa park] could not list numbers:', error.message);
      return summary;
    }
    const rows = (data ?? []) as Array<{
      id: string;
      account_id: string;
      phone_number_id: string | null;
    }>;
    const listed = new Set(rows.map((r) => r.id));
    for (const id of seenSince.keys()) {
      if (!listed.has(id)) seenSince.delete(id);
    }

    let stops = 0;
    for (const row of rows) {
      if (!row.phone_number_id) continue;
      summary.checked++;
      const tag = `[openwa park] ${row.id} (account ${row.account_id})`;
      let session: { status: string; phone: string | null };
      try {
        session = await getSession({
          apiKey: adminKey,
          sessionId: row.phone_number_id,
          timeoutMs: 5_000,
        });
      } catch (e) {
        summary.kept++;
        console.warn(`${tag}: session check failed; kept:`, errText(e));
        continue;
      }
      // A phone on the session means a linked number, and `ready` or
      // `authenticating` one that is linking: never stopped, and its
      // wait is forgotten.
      if (session.phone !== null || LINKING.has(session.status)) {
        seenSince.delete(row.id);
        summary.kept++;
        continue;
      }
      // Between two of the gateway's own retries (`disconnected`,
      // `failed`) there is no browser to stop, but the wait goes on: a
      // start that keeps failing reads `initializing` for 2 minutes in
      // about 7, so a wait that began again at each of these readings
      // would never reach `OPENWA_PARK_AFTER_MS`.
      if (!PARKABLE.has(session.status)) {
        summary.kept++;
        continue;
      }
      const at = now().getTime();
      const since = seenSince.get(row.id);
      if (since === undefined) {
        seenSince.set(row.id, at);
        summary.kept++;
        continue;
      }
      const askedAt = wanted.get(row.id);
      const askedRecently = (t: number | undefined) =>
        t !== undefined && t > at - OPENWA_PARK_AFTER_MS;
      if (
        at - since < OPENWA_PARK_AFTER_MS ||
        askedRecently(askedAt) ||
        stops >= PARK_LIMIT
      ) {
        summary.kept++;
        continue;
      }
      stops++;
      try {
        await stopSession({
          apiKey: adminKey,
          sessionId: row.phone_number_id,
          timeoutMs: 10_000,
        });
      } catch (e) {
        summary.failed++;
        console.error(`${tag}: stop failed:`, errText(e));
        continue;
      }
      seenSince.delete(row.id);
      // "Scan again" pressed while the stop was in flight: that person
      // is waiting for a code, so the session starts again.
      if (askedRecently(wanted.get(row.id))) {
        summary.kept++;
        try {
          await startSession({
            apiKey: adminKey,
            sessionId: row.phone_number_id,
          });
        } catch (e) {
          if (!isOpenWAStartUnderWay(e)) {
            console.error(
              `${tag}: restart after a raced stop failed:`,
              errText(e)
            );
          }
        }
        continue;
      }
      summary.parked++;
      console.log(
        `${tag}: stopped, nobody asked for its code for ${Math.round(
          (at - Math.max(since, askedAt ?? 0)) / 60_000
        )} min`
      );
    }
  } catch (e) {
    console.error('[openwa park] failed:', errText(e));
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

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
