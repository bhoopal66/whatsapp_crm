// ============================================================
// Outbound webhook outbox (migration 134).
//
// SQL triggers enqueue events into `webhook_event_outbox` (only for an
// account with an active endpoint subscribed to the event). The
// automations cron drains it: `webhook_outbox_claim` hands each row
// out once and marks it delivered in the same statement, so delivery
// is at-most-once like dispatchWebhookEvent; each row is then signed
// and POSTed through deliver.ts (deliverSigned), which never throws.
// A row nothing was POSTed for, because its endpoints could not be read
// or all of them have a full queue, is given back
// (`webhook_outbox_release`, 293), so at-most-once still holds.
//
// Workspaces take turns (333): a claim asks for at most
// OUTBOX_ACCOUNT_SHARE rows of one workspace and names the ones whose
// rows are still being sent, so slow receivers hold up their own
// workspace's events only, and at most a share of claimed rows.
// ============================================================

import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { deliverSigned } from '@/lib/webhooks/deliver';
import { isWebhookEvent } from '@/lib/webhooks/events';

/** Most rows one drain pass claims in total. */
export const OUTBOX_CLAIM_LIMIT = 200;
/**
 * Rows per claim. A claim marks its rows delivered at once, so a claim
 * is a debt: a slow receiver costs up to 5 s a row, and rows claimed
 * but never sent when the runtime kills the callback are lost. Small
 * claims, delivered in parallel, keep that debt inside the budget.
 */
export const OUTBOX_BATCH_SIZE = 10;
/** Rows of one workspace claimed and not yet sent, at most. */
export const OUTBOX_ACCOUNT_SHARE = 2;
/** No new claim starts after this long. */
export const OUTBOX_DEADLINE_MS = 30_000;
/** The pass ends here; rows still being sent go on without it. */
export const OUTBOX_PASS_MS = 45_000;

// Workspaces with rows being sent, a pass that ended included. One per
// process, on globalThis: Next.js may bundle this module more than once.
function busyAccounts(): Map<string, number> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, number> | undefined
  >;
  return (g.__wacrmWebhookOutboxBusy ??= new Map());
}

interface OutboxRow {
  id: number | string;
  account_id: string;
  event: string;
  payload: Record<string, unknown> | null;
  created_at: string;
}

export interface OutboxDrainResult {
  claimed: number;
  delivered: number;
  failed: number;
  /** True when the deadline, or rows given back, stopped the drain with
   *  the cap not reached. */
  stoppedEarly: boolean;
}

/** Returns whether the row was handed to delivery; `released` is told
 *  of a row that went back to the queue. */
async function deliverRow(
  db: SupabaseClient,
  row: OutboxRow,
  released: () => void
): Promise<boolean> {
  if (!isWebhookEvent(row.event)) {
    console.warn('[webhooks] outbox row with unknown event:', row.id);
    return false;
  }
  const payload = row.payload ?? {};
  const occurredAt =
    typeof payload.occurred_at === 'string'
      ? payload.occurred_at
      : row.created_at;
  const sent = await deliverSigned(
    db,
    row.account_id,
    row.event,
    {
      id: randomUUID(),
      event: row.event,
      occurred_at: occurredAt,
      account_id: row.account_id,
      data: payload,
    },
    { outbox: true }
  );
  if (sent === false) {
    released();
    const { error } = await db.rpc('webhook_outbox_release', { p_id: row.id });
    if (error) {
      console.error(
        `[webhooks] outbox row ${row.id} could not be given back:`,
        error.message
      );
    }
    return false;
  }
  return true;
}

/**
 * Drains the outbox: claims rows while fewer than OUTBOX_BATCH_SIZE are
 * being sent, until nothing is left to claim, OUTBOX_CLAIM_LIMIT rows
 * are claimed, a row is given back (the next claim would hand out the
 * same one), or the deadline passes (rows not yet claimed wait for the
 * next run). Waits for what is being sent until `passMs`. A claim
 * failure throws (the cron logs it); a delivery failure does not.
 */
export async function drainWebhookOutbox(
  db: SupabaseClient,
  opts: { deadlineMs?: number; passMs?: number; now?: () => number } = {}
): Promise<OutboxDrainResult> {
  const now = opts.now ?? Date.now;
  const deadlineMs = opts.deadlineMs ?? OUTBOX_DEADLINE_MS;
  const passMs = opts.passMs ?? OUTBOX_PASS_MS;
  const start = now();
  const busy = busyAccounts();
  const running = new Set<Promise<void>>();
  // Served their whole share last time: the queue may hold more of them.
  const mayHaveMore = new Set<string>();
  let turns = true; // false on a database before 333
  let givenBack = false;
  const result: OutboxDrainResult = {
    claimed: 0,
    delivered: 0,
    failed: 0,
    stoppedEarly: false,
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const passOver = new Promise<'over'>((resolve) => {
    timer = setTimeout(() => resolve('over'), passMs);
  });

  const send = (row: OutboxRow): void => {
    busy.set(row.account_id, (busy.get(row.account_id) ?? 0) + 1);
    const p: Promise<void> = deliverRow(db, row, () => {
      givenBack = true;
    })
      .then(
        (ok) => ok,
        () => false
      )
      .then((ok) => {
        if (ok) result.delivered += 1;
        else result.failed += 1;
        const left = (busy.get(row.account_id) ?? 1) - 1;
        if (left > 0) busy.set(row.account_id, left);
        else busy.delete(row.account_id);
        running.delete(p);
      });
    running.add(p);
  };

  try {
    while (result.claimed < OUTBOX_CLAIM_LIMIT) {
      if (now() - start >= deadlineMs) {
        result.stoppedEarly = true;
        break;
      }
      const size = Math.min(
        OUTBOX_BATCH_SIZE - running.size,
        OUTBOX_CLAIM_LIMIT - result.claimed
      );
      if (size <= 0 || (!turns && running.size > 0)) {
        if ((await Promise.race([...running, passOver])) === 'over') break;
        if (givenBack) break;
        continue;
      }
      const skip = [...busy.keys()];
      const { data, error } = turns
        ? await db.rpc('webhook_outbox_claim_turns', {
            p_limit: size,
            p_per_account: OUTBOX_ACCOUNT_SHARE,
            p_skip: skip,
          })
        : await db.rpc('webhook_outbox_claim', { p_limit: size });
      if (error) {
        if (turns && error.code === 'PGRST202') {
          turns = false;
          continue;
        }
        throw new Error(`webhook_outbox_claim failed: ${error.message}`);
      }
      const rows = (Array.isArray(data) ? data : []) as OutboxRow[];
      result.claimed += rows.length;
      for (const row of rows) send(row);
      if (givenBack) break;

      const served = new Map<string, number>();
      for (const r of rows)
        served.set(r.account_id, (served.get(r.account_id) ?? 0) + 1);
      for (const [id, n] of served)
        if (n >= OUTBOX_ACCOUNT_SHARE) mayHaveMore.add(id);
      if (rows.length >= size) continue;

      // A short claim: every workspace not skipped gave what it had, or
      // its share.
      if (!turns) break;
      for (const id of mayHaveMore)
        if (!skip.includes(id) && (served.get(id) ?? 0) < OUTBOX_ACCOUNT_SHARE)
          mayHaveMore.delete(id);
      if (mayHaveMore.size === 0) break;
      if (running.size === 0) {
        // The rows were sent while the claim ran, so it skipped workspaces
        // that are free now. One still busy belongs to another pass: it is
        // skipped again, and waiting for it here would spin.
        if ([...mayHaveMore].every((id) => busy.has(id))) break;
        continue;
      }
      if ((await Promise.race([...running, passOver])) === 'over') break;
      if (givenBack) break;
    }
    if (givenBack) result.stoppedEarly = true;
    if (running.size > 0) {
      const all = Promise.all(running);
      if ((await Promise.race([all, passOver])) === 'over')
        result.stoppedEarly = true;
    }
    if (givenBack) result.stoppedEarly = true;
  } finally {
    clearTimeout(timer);
  }
  return { ...result };
}

/** Deletes delivered rows older than 7 days; returns how many. Throws on failure. */
export async function purgeWebhookOutbox(db: SupabaseClient): Promise<number> {
  const { data, error } = await db.rpc('webhook_outbox_purge');
  if (error) throw new Error(`webhook_outbox_purge failed: ${error.message}`);
  return typeof data === 'number' ? data : 0;
}
