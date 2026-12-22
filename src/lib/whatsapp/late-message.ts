/**
 * A customer's message this long after it was written was not heard when it
 * was: WhatsApp had blocked the number, or its phone was not linked. The whole
 * backlog comes at once when the number is back.
 */
export const LATE_AFTER_MS = 60 * 60_000;

/** Whether a message written at `sentAt` (ISO) reaches us late. An unreadable time is not late. */
export function isLateMessage(
  sentAt: string | null | undefined,
  nowMs: number
): boolean {
  const at = Date.parse(sentAt ?? '');
  return nowMs - at > LATE_AFTER_MS;
}
