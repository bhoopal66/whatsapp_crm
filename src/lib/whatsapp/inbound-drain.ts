/**
 * The automations cron's half of the durable queue (migration 264): run
 * the events a webhook left behind, ring for the dead ones, purge.
 *
 * Logs counts and error codes only, never customer text.
 */

import { processInboundEvent } from './inbound-events';
import {
  claimInboundEvents,
  notifyDeadInboundEvents,
  purgeInboundEvents,
  settleInboundEvent,
  type ClaimedEvent,
} from './webhook-inbox';

export const DRAIN_MAX_EVENTS = 50;
/** Receipts, counted apart: 326 answers one when no message is due. */
export const DRAIN_MAX_STATUSES = 30;
export const DRAIN_BUDGET_MS = 40_000;
/** How long one event holds the next one back. */
export const DRAIN_EVENT_MS = 15_000;

const reason = (err: unknown) =>
  err instanceof Error ? err.message : 'unknown error';

async function processAndSettle(event: ClaimedEvent): Promise<void> {
  const outcome = await processInboundEvent(event, { attempt: event.attempt });
  await settleInboundEvent(event.id, event.attempt, outcome);
}

/** True once `work` is over, false when `ms` passed first. */
async function within(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms));
  });
  try {
    return await Promise.race([work.then(() => true as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One row claimed at a time, so a killed tick holds few leases and not a
 * batch of them. Throws when the claim does; what is settled stays so.
 *
 * The queue is every workspace's, so an event holds the next one back for
 * `DRAIN_EVENT_MS` at most. A slower one is left running and settles
 * itself (its five-minute lease covers a kill); its promise goes into
 * `unfinished`, which the caller awaits inside the same after(). What
 * takes long is the automations of a message. They cannot move to a lane
 * of their own: whether a keyword or meaning automation acted decides the
 * meaning trigger and the AI stand-down, and the event settles only after
 * that fan-out (issues #301 and #409). They are bounded by
 * `src/lib/automations/limits.ts` and by this soft limit instead.
 */
export async function drainInboundEvents(
  now: () => number = Date.now,
  unfinished: Promise<void>[] = []
): Promise<{ processed: number }> {
  const deadline = now() + DRAIN_BUDGET_MS;
  let messages = 0;
  let statuses = 0;
  while (
    messages < DRAIN_MAX_EVENTS &&
    statuses < DRAIN_MAX_STATUSES &&
    now() < deadline
  ) {
    const [event] = await claimInboundEvents(1);
    if (!event) break;
    if (event.kind === 'status') statuses++;
    else messages++;
    const work = processAndSettle(event);
    if (!(await within(work, Math.min(DRAIN_EVENT_MS, deadline - now())))) {
      console.error(`[inbound-drain] ${event.kind} ${event.id} is slow`);
      unfinished.push(
        work.catch((err) => {
          console.error('[inbound-drain] a slow event failed:', reason(err));
        })
      );
    }
  }
  return { processed: messages + statuses };
}

/**
 * Drain, then bells, then purge; one failing never stops the next. Events
 * still running are awaited last, so after() sees them to their end.
 */
export async function runInboundQueueTick(): Promise<void> {
  const unfinished: Promise<void>[] = [];
  try {
    const { processed } = await drainInboundEvents(Date.now, unfinished);
    if (processed > 0) {
      console.log(`[inbound-drain] retried ${processed} inbound event(s)`);
    }
  } catch (err) {
    console.error('[inbound-drain] drain failed:', reason(err));
  }
  try {
    for (const { accountId, events } of await notifyDeadInboundEvents()) {
      console.error(
        `[inbound-drain] ${events} inbound event(s) given up on account ${accountId}`
      );
    }
  } catch (err) {
    console.error('[inbound-drain] dead-event bells failed:', reason(err));
  }
  try {
    await purgeInboundEvents();
  } catch (err) {
    console.error('[inbound-drain] purge failed:', reason(err));
  }
  await Promise.all(unfinished);
}
