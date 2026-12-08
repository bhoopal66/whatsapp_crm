// ============================================================
// "Skip numbers with an active chat or an open application"
// (migration 408): the broadcast wizard's box, ticked unless the admin
// unticks it.
//
// Who is busy is decided in SQL, twice over the same two conditions:
// `broadcast_busy_contacts` (everyone at once, when a campaign is built:
// use-broadcast-sending.ts) and `broadcast_contact_busy` (one recipient,
// asked again just before each send: broadcast-core.ts).
// `verify-broadcast-skip-active.sql` holds the two to one answer.
//   - An active chat: any chat of the contact with a message in the last
//     N days. A broadcast writes no message into a chat, so being sent
//     one does not make a chat active; replying to it does.
//   - An open application: a case of the contact that is not closed.
// A workspace holds one contact per number (022), so a busy contact is
// a busy number.
//
// Client-safe.
// ============================================================

/** The period a new campaign starts with. */
export const ACTIVE_SKIP_DEFAULT_DAYS = 90;

/** 408's CHECK on `broadcasts.skip_active_days`. */
export const ACTIVE_SKIP_MAX_DAYS = 365;

/** The periods the wizard offers, in days. */
export const ACTIVE_SKIP_PERIODS = [30, 60, 90, 180] as const;

/**
 * The rule's period as a wizard state, a draft or an `audience_filter`
 * holds it; 0 = switched off. On unless it was switched off: only a
 * stored 0 is off. A draft saved before the rule existed (no value) and
 * a value that cannot be read both come back as the default, never as
 * "send to everyone".
 */
export function normalizeSkipActiveDays(value: unknown): number {
  if (value === 0) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return ACTIVE_SKIP_DEFAULT_DAYS;
  }
  return Math.min(ACTIVE_SKIP_MAX_DAYS, Math.max(1, Math.floor(value)));
}

/**
 * The period a campaign ROW carries (`broadcasts.skip_active_days`).
 * Null: the campaign was built without the rule, so the delivery does
 * not apply it either. Unlike the wizard's reading above, nothing here
 * defaults to on: a campaign created before 408, or with the box
 * unticked, must go out as it was built.
 */
export function storedSkipActiveDays(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= ACTIVE_SKIP_MAX_DAYS
    ? value
    : null;
}

/** What `broadcast_contact_busy` answers for a busy recipient. */
export const BUSY_REASONS = ['open_case', 'active_chat'] as const;
export type BusyReason = (typeof BUSY_REASONS)[number];

/**
 * The failure reason stamped on a recipient the rule skips at delivery.
 * Any answer other than "not busy" (null) skips, so an answer this build
 * does not know still gets a reason instead of a message.
 */
export function activeSkipReason(reason: unknown): string {
  if (reason === 'open_case') {
    return 'Skipped: the customer has an open application';
  }
  if (reason === 'active_chat') {
    return 'Skipped: the customer has an active chat';
  }
  return 'Skipped: the customer has an active chat or an open application';
}
