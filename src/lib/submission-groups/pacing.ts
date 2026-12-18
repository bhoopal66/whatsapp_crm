/**
 * The pace of WhatsApp group creation per number (457). On 2026-12-18 one of
 * our group-making numbers made 13 WhatsApp groups in 6 minutes during a burst
 * of new Compass cases, and WhatsApp logged out both numbers. WhatsApp
 * publishes no limit, so creates are spaced out well below that burst: at
 * least 10 minutes apart on one number, at most 4 an hour and 20 a day. A
 * backlog of about 20 groups still clears in a few hours over two numbers.
 *
 * The database keeps the pace (wa_group_create_slot, service role only): a
 * create takes a slot first, and a group with no slot stays pending with
 * waitingForPaceText in wa_create_error until a later retry gets one.
 * Client-safe: no imports.
 */

/** Least time between two group creations on one number. */
export const GROUP_CREATE_MIN_GAP_MS = 10 * 60_000;
/** Most group creations on one number in any hour. */
export const GROUP_CREATE_PER_HOUR = 4;
/** Most group creations on one number in any day. */
export const GROUP_CREATE_PER_DAY = 20;

/**
 * What a group waiting for its number's pace shows. Plain text, never an
 * unconfirmed attempt (unconfirmedCreate reads only "Attempt …" / "Stopped …"),
 * so a wait is not counted.
 */
export function waitingForPaceText(nextAt: Date): string {
  return `Waiting for this number: it can make its next group at ${nextAt.toISOString()}`;
}
