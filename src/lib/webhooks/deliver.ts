// ============================================================
// Outbound webhook delivery.
//
// `dispatchWebhookEvent` finds the account's active endpoints
// subscribed to an event, signs one JSON payload, and POSTs it to
// each in parallel. It is best-effort and never throws — callers fire
// it from the inbound webhook's `after()` block, where a failed
// delivery must not affect the 200 OK returned to Meta.
//
// Delivery semantics (documented in docs/public-api.md):
//   - At-most-once per event, single attempt with a short timeout.
//   - Each consecutive failure bumps `failure_count`; once it crosses
//     MAX_CONSECUTIVE_FAILURES and the streak spans 30 minutes (293),
//     the endpoint is auto-disabled (`is_active = false`) and the
//     owners and admins are rung. A success resets the counter (the
//     293 trigger clears `first_failure_at` with it) and stamps
//     `last_delivery_at`.
//   - At most MAX_DELIVERIES at once in the process and
//     MAX_DELIVERIES_PER_ACCOUNT of one workspace, workspaces in turns;
//     past MAX_WAITING_PER_ENDPOINT waiting ones of an endpoint, or
//     MAX_WAITING_PER_ACCOUNT of the workspace, a delivery is dropped.
//     Outbox deliveries have a second queue of the same limits, so they
//     never wait behind live events. A DNS lookup has a time limit of
//     its own (bounded-lookup.ts).
//   - A delivery that waited reads its endpoint again; one that cannot
//     be read is dropped, not sent: the admin may just have switched
//     it off.
//   - Durable retry-with-backoff would need a queue/worker (a
//     follow-up); in-process retries inside `after()` would burn the
//     route's duration budget without a real durability guarantee.
// ============================================================

import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import { after } from 'next/server';

import { decrypt } from '@/lib/whatsapp/encryption';
import { buildSignatureHeader } from '@/lib/webhooks/sign';
import { boundedLookup } from '@/lib/webhooks/bounded-lookup';
import { FairQueue, QueueFullError } from '@/lib/webhooks/fair-queue';
import {
  isDeliverableUrl,
  safeFetch,
  type Resolver,
} from '@/lib/webhooks/ssrf';
import type { WebhookEvent } from '@/lib/webhooks/events';
import { logText } from '@/lib/log-text';

/** How long a request's `after()` waits for deliveries still running. */
export const AFTER_WAIT_MS = 20_000;

/** Per-endpoint HTTP timeout. Kept short — this runs in `after()`. */
export const DELIVERY_TIMEOUT_MS = 5000;

/** Deliveries at once, in the process and of one workspace, per queue. */
export const MAX_DELIVERIES = 8;
export const MAX_DELIVERIES_PER_ACCOUNT = 2;
/** Deliveries of one endpoint waiting for a slot. */
export const MAX_WAITING_PER_ENDPOINT = 2000;
/**
 * Deliveries of one workspace waiting, all its endpoints together, per
 * queue. Twice one endpoint's share: one stuck endpoint fills half and
 * the workspace's others keep 2,000 between them, while a workspace of
 * 20 stuck endpoints (333's limit) holds 4,000 waiting payloads a queue,
 * not 40,000.
 */
export const MAX_WAITING_PER_ACCOUNT = 2 * MAX_WAITING_PER_ENDPOINT;
/** After this long in the queue an endpoint is read again before its POST. */
export const RECHECK_AFTER_MS = 1000;
/**
 * How long dispatchWebhookEvent waits. The inbound pipeline awaits it
 * before it stores a message, so a workspace's queue must not hold up
 * its own chats; the deliveries go on.
 */
export const DISPATCH_WAIT_MS = 8000;

// One of each per process, on globalThis: Next.js may bundle this module
// more than once.
function deliveries(outbox: boolean): FairQueue {
  const g = globalThis as unknown as Record<string, FairQueue | undefined>;
  const name = outbox
    ? '__wacrmWebhookOutboxDeliveries'
    : '__wacrmWebhookDeliveries';
  return (g[name] ??= new FairQueue({
    total: MAX_DELIVERIES,
    perKey: MAX_DELIVERIES_PER_ACCOUNT,
    maxWaiting: MAX_WAITING_PER_ENDPOINT,
    maxWaitingPerKey: MAX_WAITING_PER_ACCOUNT,
  }));
}

/** Auto-disable an endpoint after this many consecutive failures, once
 *  they span 30 minutes (record_webhook_failure, 293). */
export const MAX_CONSECUTIVE_FAILURES = 15;

/** A delivery that waited, whose endpoint could not be read again. */
class UncheckedError extends Error {}

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  api_key?: EndpointKey | EndpointKey[] | null;
}

interface DeliverOptions {
  /** Send through the outbox's own queue. */
  outbox?: boolean;
  /** Kept up to date with the deliveries not finished yet. */
  progress?: { left?: number };
}

interface EndpointKey {
  expires_at: string | null;
  revoked_at: string | null;
}

/**
 * Deliver `event` (+ `data`) to every active endpoint of `accountId`
 * subscribed to it. Never throws.
 */
export async function dispatchWebhookEvent(
  db: SupabaseClient,
  accountId: string,
  event: WebhookEvent,
  data: unknown
): Promise<void> {
  // Sign the exact bytes we send so a receiver can recompute the
  // HMAC over the raw request body. `id` is a per-delivery uuid the
  // receiver can dedupe on (deliveries are at-least-once and may
  // repeat / arrive out of order).
  const progress: { left?: number } = {};
  const sent = deliverSigned(
    db,
    accountId,
    event,
    {
      id: randomUUID(),
      event,
      occurred_at: new Date().toISOString(),
      account_id: accountId,
      data,
    },
    { progress }
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = await Promise.race([
    sent.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), DISPATCH_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (!late) return;
  try {
    // The runtime waits for what is left once the route has answered,
    // within bounds: it waits for it at a restart too, with the port shut.
    after(
      Promise.race([
        sent,
        new Promise<void>((resolve) => {
          setTimeout(resolve, AFTER_WAIT_MS).unref?.();
        }),
      ])
    );
  } catch {
    // Outside a request: the deliveries go on, but nothing waits for them.
    console.warn(
      `[webhooks] ${event}: ${progress.left ?? 'all'} deliveries of account ${accountId} unfinished, nothing waits for them`
    );
  }
}

/**
 * Sign `envelope` once and POST it to every active endpoint of
 * `accountId` subscribed to `event`. Shared by dispatchWebhookEvent and
 * the outbox drain (outbox.ts). Never throws.
 *
 * False only when nothing was sent, because the endpoints could not be
 * read or every one of them has a full queue: the caller may try again.
 * True otherwise, however the POSTs went.
 */
export async function deliverSigned(
  db: SupabaseClient,
  accountId: string,
  event: WebhookEvent,
  envelope: Record<string, unknown>,
  { outbox = false, progress = {} }: DeliverOptions = {}
): Promise<boolean> {
  let rows: EndpointRow[];
  try {
    const { data, error } = await db
      .from('webhook_endpoints')
      .select('id, url, secret, api_key:api_keys(expires_at, revoked_at)')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .contains('events', [event]);

    if (error) throw new Error(error.message);
    // An expired key ends the endpoint it made: nothing fires at that
    // moment (315 switches off on revoke), so it is asked here.
    rows = ((data ?? []) as unknown as EndpointRow[]).filter(keyStillLive);
  } catch (err) {
    console.error(
      `[webhooks] ${event}: endpoints could not be read, nothing sent:`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
  progress.left = rows.length;
  if (rows.length === 0) return true;

  try {
    const queuedAt = Date.now();
    const payload = JSON.stringify(envelope);
    const settled = await Promise.allSettled(
      rows.map((row) =>
        deliveries(outbox)
          .run(accountId, row.id, async () => {
            const waited = Date.now() - queuedAt;
            if (waited > RECHECK_AFTER_MS) {
              const on = await stillActive(db, row);
              if (on === null) throw new UncheckedError();
              if (!on) return;
            }
            await deliverOne(db, accountId, row, event, payload);
          })
          .finally(() => {
            progress.left! -= 1;
          })
      )
    );
    const dropped = settled.filter(
      (s) =>
        s.status === 'rejected' &&
        (s.reason instanceof QueueFullError ||
          s.reason instanceof UncheckedError)
    ).length;
    if (dropped > 0) {
      console.warn(
        `[webhooks] ${event}: ${dropped} deliveries of account ${accountId} dropped, their queue is full or their endpoint could not be read again`
      );
      if (dropped === rows.length) return false;
    }
  } catch (err) {
    // Never let a delivery problem bubble into the webhook response.
    console.error('[webhooks] dispatch failed:', err);
  }
  return true;
}

/** Made by no key (before 315), or by one that still works. */
function keyStillLive(row: EndpointRow): boolean {
  const key = Array.isArray(row.api_key) ? row.api_key[0] : row.api_key;
  if (!key) return true;
  if (key.revoked_at) return false;
  return !key.expires_at || Date.parse(key.expires_at) > Date.now();
}

/** Whether an endpoint that waited is still switched on; null when it
 *  cannot be read. Not taken to be on: during a PostgREST blip that
 *  would POST to an endpoint an admin has just switched off. */
async function stillActive(
  db: SupabaseClient,
  row: EndpointRow
): Promise<boolean | null> {
  try {
    const { data, error } = await db
      .from('webhook_endpoints')
      .select('is_active')
      .eq('id', row.id)
      .maybeSingle();
    return error ? null : data?.is_active === true;
  } catch {
    return null;
  }
}

async function deliverOne(
  db: SupabaseClient,
  accountId: string,
  row: EndpointRow,
  event: WebhookEvent,
  payload: string
): Promise<void> {
  // One lookup a delivery: the check below and safeFetch's connect see
  // the same answer, and safeFetch vets it again.
  let answer: ReturnType<Resolver> | undefined;
  const resolve: Resolver = (host) =>
    (answer ??= boundedLookup(accountId, host));

  // SSRF guard: refuse to POST to a host that resolves to a private /
  // loopback / link-local address. Counts as a failure so a
  // misconfigured internal URL surfaces and eventually auto-disables.
  // This is the early check; `safeFetch` below re-vets the address it
  // connects to. A lookup that takes too long fails here as well.
  if (!(await isDeliverableUrl(row.url, { resolve }))) {
    console.warn('[webhooks] refusing non-public delivery target for', row.id);
    await recordFailure(db, row);
    return;
  }

  let secret: string;
  try {
    secret = decrypt(row.secret);
  } catch (err) {
    // A row whose secret can't be decrypted can never produce a valid
    // signature — count it as a failure so it eventually auto-disables.
    console.error('[webhooks] secret decrypt failed for', row.id, err);
    await recordFailure(db, row);
    return;
  }

  // Signed when it is sent: a receiver refuses an old timestamp, and the
  // delivery may have waited.
  const signature = buildSignatureHeader(
    payload,
    secret,
    Math.floor(Date.now() / 1000)
  );

  try {
    const res = await safeFetch(
      row.url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Taamul-Event': event,
          'X-Taamul-Webhook-Id': row.id,
          'X-Taamul-Signature': signature,
          // Legacy header names, kept because receivers registered
          // before the wacrm → Taamul Connect rename verify against
          // them. Same value, same secret — dropping them silently
          // breaks every endpoint whose handler still reads the old
          // name. Remove once integrators have migrated.
          'X-Wacrm-Event': event,
          'X-Wacrm-Webhook-Id': row.id,
          'X-Wacrm-Signature': signature,
        },
        body: payload,
        // Do NOT follow redirects — a public URL could 3xx-bounce to an
        // internal address, bypassing the SSRF check above. A 3xx is a
        // misconfiguration; treat it as a failure.
        redirect: 'manual',
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      },
      { resolve }
    );
    // The body is never read; release the socket now.
    void res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`endpoint responded ${res.status}`);

    // Success: clear the failure streak.
    await db
      .from('webhook_endpoints')
      .update({ failure_count: 0, last_delivery_at: new Date().toISOString() })
      .eq('id', row.id);
  } catch (err) {
    console.warn(
      `[webhooks] delivery to ${logText(row.id)} failed:`,
      logText(err)
    );
    await recordFailure(db, row);
  }
}

async function recordFailure(
  db: SupabaseClient,
  row: EndpointRow
): Promise<void> {
  // Atomic increment (+ auto-disable at the threshold) via a SQL
  // function — a read-modify-write here would lose increments when two
  // deliveries to the same endpoint run concurrently (e.g.
  // conversation.created + message.received for one inbound message),
  // so a dead endpoint might never reach the disable threshold.
  const { error } = await db.rpc('record_webhook_failure', {
    endpoint_id: row.id,
    max_failures: MAX_CONSECUTIVE_FAILURES,
  });
  if (error) {
    console.error(
      '[webhooks] record_webhook_failure failed for',
      row.id,
      error
    );
  }
}
