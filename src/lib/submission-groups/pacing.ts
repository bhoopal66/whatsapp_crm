/**
 * The pace of WhatsApp group creation per number (457). On 2026-12-18 one of
 * our group-making numbers made 13 WhatsApp groups in 6 minutes during a burst
 * of new Compass cases, and WhatsApp logged out both numbers. WhatsApp
 * publishes no limit, so creates are spaced out well below that burst: at
 * least 10 minutes apart on one number, at most 4 an hour and 20 a day. A
 * backlog of about 20 groups still clears in a few hours over two numbers.
 *
 * A phone that was just linked did not stand even that: on 2026-12-21 one
 * stopped answering 38 minutes after it was linked, having made 4 groups. So a
 * number first rests for a day and then goes slowly for a week (the product
 * owner's rule, 2026-12-22).
 *
 * Two groups of a workspace are kept apart as well, whichever of its numbers
 * make them ("only create in a safe interval", the product owner, 2026-12-23):
 * most hold the same bank's people, so several phones at once look like one
 * sender to WhatsApp.
 *
 * The database keeps the pace (wa_group_spaced_slot, service role only): a
 * create takes a slot first, and a group with no slot stays pending with
 * waitingForPaceText in wa_create_error until a later retry gets one. It gives
 * none in the workspace's quiet hours either (476).
 * Client-safe: no imports.
 */

/** What `wa_group_spaced_slot` allows one number. */
export interface GroupPace {
  /** Least time between two group creations. */
  minGapMs: number;
  /** Most group creations in any hour. */
  perHour: number;
  /** Most group creations in any day. */
  perDay: number;
  /** Least time since the workspace's last one, on any number (477). */
  apartMs: number;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export const GROUP_PACE: GroupPace = {
  minGapMs: 10 * 60_000,
  perHour: 4,
  perDay: 20,
  apartMs: 15 * 60_000,
};

/** For a week after the rest. */
export const SLOW_GROUP_PACE: GroupPace = {
  minGapMs: HOUR_MS,
  perHour: 1,
  perDay: 5,
  apartMs: 30 * 60_000,
};

/** After its phone was linked, a number makes no group this long. */
export const GROUP_REST_MS = DAY_MS;

/** The slow pace holds until this long after the link. */
export const GROUP_SLOW_UNTIL_MS = GROUP_REST_MS + 7 * DAY_MS;

/**
 * The pace of a number linked since `since` (null: not known, so not lately),
 * or until when it rests.
 */
export function groupPaceOf(
  since: Date | null,
  now: Date
): GroupPace | { restsUntil: Date } {
  if (since === null) return GROUP_PACE;
  const linkedMs = now.getTime() - since.getTime();
  if (linkedMs < GROUP_REST_MS)
    return { restsUntil: new Date(since.getTime() + GROUP_REST_MS) };
  return linkedMs < GROUP_SLOW_UNTIL_MS ? SLOW_GROUP_PACE : GROUP_PACE;
}

/**
 * What numbers that take turns all keep: the slowest of their paces. With its
 * own, the one linked longest ago would make four times as many as the others,
 * and WhatsApp blocks the phone that makes the most.
 */
export function slowestPace(paces: readonly GroupPace[]): GroupPace {
  return paces.reduce(
    (a, b) => ({
      minGapMs: Math.max(a.minGapMs, b.minGapMs),
      perHour: Math.min(a.perHour, b.perHour),
      perDay: Math.min(a.perDay, b.perDay),
      apartMs: Math.max(a.apartMs, b.apartMs),
    }),
    GROUP_PACE
  );
}

/**
 * What a group waiting for its number's pace shows. Plain text, never an
 * unconfirmed attempt (unconfirmedCreate reads only "Attempt …" / "Stopped …"),
 * so a wait is not counted.
 */
export function waitingForPaceText(nextAt: Date): string {
  return `Waiting for this number: it can make its next group at ${nextAt.toISOString()}`;
}
