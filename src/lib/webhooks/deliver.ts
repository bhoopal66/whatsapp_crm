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
//   - Durable retry-with-backoff would need a queue/worker (a
//     follow-up); in-process retries inside `after()` would burn the
//     route's duration budget without a real durability guarantee.
// ============================================================

import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt } from '@/lib/whatsapp/encryption';
import { buildSignatureHeader } from '@/lib/webhooks/sign';
import { isDeliverableUrl, safeFetch } from '@/lib/webhooks/ssrf';
import type { WebhookEvent } from '@/lib/webhooks/events';

/** Per-endpoint HTTP timeout. Kept short — this runs in `after()`. */
export const DELIVERY_TIMEOUT_MS = 5000;

/** Auto-disable an endpoint after this many consecutive failures, once
 *  they span 30 minutes (record_webhook_failure, 293). */
export const MAX_CONSECUTIVE_FAILURES = 15;

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  api_key?: EndpointKey | EndpointKey[] | null;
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
  await deliverSigned(db, accountId, event, {
    id: randomUUID(),
    event,
    occurred_at: new Date().toISOString(),
    account_id: accountId,
    data,
  });
}

/**
 * Sign `envelope` once and POST it to every active endpoint of
 * `accountId` subscribed to `event`. Shared by dispatchWebhookEvent and
 * the outbox drain (outbox.ts). Never throws.
 *
 * False only when the endpoints could not be read: nothing was sent, so
 * the caller may try again. True otherwise, however the POSTs went.
 */
export async function deliverSigned(
  db: SupabaseClient,
  accountId: string,
  event: WebhookEvent,
  envelope: Record<string, unknown>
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
  if (rows.length === 0) return true;

  try {
    const payload = JSON.stringify(envelope);
    const tsSeconds = Math.floor(Date.now() / 1000);

    await Promise.allSettled(
      rows.map((row) => deliverOne(db, row, event, payload, tsSeconds))
    );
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

async function deliverOne(
  db: SupabaseClient,
  row: EndpointRow,
  event: WebhookEvent,
  payload: string,
  tsSeconds: number
): Promise<void> {
  // SSRF guard: refuse to POST to a host that resolves to a private /
  // loopback / link-local address. Counts as a failure so a
  // misconfigured internal URL surfaces and eventually auto-disables.
  // This is the early check; `safeFetch` below re-vets the address it
  // connects to, so a DNS answer that flips in between is refused too.
  if (!(await isDeliverableUrl(row.url))) {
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

  const signature = buildSignatureHeader(payload, secret, tsSeconds);

  try {
    const res = await safeFetch(row.url, {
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
    });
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
      `[webhooks] delivery to ${row.id} failed:`,
      err instanceof Error ? err.message : err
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
