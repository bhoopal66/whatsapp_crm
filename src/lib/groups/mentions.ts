/** Most mentions one group send carries. */
export const MENTIONS_MAX = 50;

const PHONE_DIGITS = /^\d{8,15}$/;

/**
 * The `mentions` a group send may carry: phone numbers (digits only, country
 * code, no '+') that the text really contains as `@<digits>` not followed by
 * another digit. Anything else is dropped, never refused — a bad `mentions`
 * value must not fail the send.
 */
export function normalizeMentions(text: string, raw: unknown): string[] {
  if (!Array.isArray(raw) || typeof text !== 'string') return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= MENTIONS_MAX) break;
    if (typeof entry !== 'string') continue;
    const digits = entry.trim().replace(/^\+/, '');
    if (!PHONE_DIGITS.test(digits) || out.includes(digits)) continue;
    if (!new RegExp(`@${digits}(?!\\d)`).test(text)) continue;
    out.push(digits);
  }
  return out;
}
