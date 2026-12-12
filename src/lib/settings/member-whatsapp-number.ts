// A member's personal WhatsApp number (Settings → Members): staff alerts
// (migration 415) send to it and nothing else does. This turns what the dialog's
// field holds into the `phone` the route takes, or refuses it before a
// request: blank removes the number, anything else must read as an
// international number. The route validates again and decides.

import { formatPhoneDisplay } from '@/lib/contacts/phone-format';
import { validateContactPhone } from '@/lib/contacts/phone-validation';

export type MemberWhatsappDraft =
  { ok: true; phone: string | null } | { ok: false };

/**
 * The request body's `phone` for a typed draft: null for a blank one
 * (remove), the normalised digits for a valid one, or not ok.
 */
export function memberWhatsappRequestPhone(draft: string): MemberWhatsappDraft {
  if (!draft.trim()) return { ok: true, phone: null };
  const checked = validateContactPhone(draft);
  return checked.ok ? { ok: true, phone: checked.normalized } : { ok: false };
}

/** The saved digits as the field and the roster show them. */
export function memberWhatsappDisplay(
  digits: string | null | undefined
): string {
  return digits ? formatPhoneDisplay(`+${digits}`) : '';
}
