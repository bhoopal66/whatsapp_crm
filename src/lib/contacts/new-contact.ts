/**
 * The contact form's own rules (Contacts -> Add contact, the call card's
 * new caller, and editing on the customer page), kept pure so they are
 * tested.
 *
 * Most numbers are UAE mobiles, so a new contact's phone starts as
 * "+971 5": the person types the rest, or deletes the 5 or the whole
 * code for another number. Nothing here assumes the UAE for a number
 * the person typed in full: `validateContactPhone` still decides.
 */
import { latinDigits } from '@/lib/contacts/digits';
import { withUaeCountryCode } from '@/lib/contacts/phone-validation';

/** What a new contact's phone field starts with. */
export const UAE_PHONE_PREFILL = '+971 5';

/** The phone a new contact's form starts with: the caller's, or the prefill. */
export function initialContactPhone(
  initialPhone: string | null | undefined
): string {
  return initialPhone?.trim() ? initialPhone : UAE_PHONE_PREFILL;
}

/**
 * True while the field holds the prefill or part of it ("+971 5",
 * "+971", "+"), or nothing: no number has been typed yet, so the phone
 * counts as missing and no duplicate is looked up.
 */
export function isOnlyPhonePrefill(value: string): boolean {
  const typed = value.replace(/\s+/g, '');
  return UAE_PHONE_PREFILL.replace(/\s+/g, '').startsWith(typed);
}

/**
 * A paste into a field that still holds only the prefill. A whole number
 * (one that starts with + or 00, or has 9 digits or more) replaces the
 * prefill instead of landing after "+971 5", and a UAE mobile written
 * locally ("050 123 4567", "501234567") gets its +971: that is what the
 * prefill offered. Null: let the paste happen as usual (the field holds
 * more than the prefill, or the paste is the rest of a number).
 */
export function phoneAfterPaste(
  current: string,
  pasted: string
): string | null {
  if (!isOnlyPhonePrefill(current)) return null;
  const text = latinDigits(pasted).trim();
  if (!text) return null;
  const digits = text.replace(/\D/g, '');
  if (!/^(\+|00)/.test(text) && digits.length < 9) return null;
  const uae = withUaeCountryCode(text);
  return uae === text ? text : `+${uae}`;
}

/**
 * Whether the form insists on a name. A new contact always needs one.
 * An edit may not clear a name the contact has, but a contact saved
 * without one (by an inbound message) stays editable without adding one.
 */
export function contactNameRequired(
  isEdit: boolean,
  savedName: string | null | undefined
): boolean {
  return !isEdit || !!savedName?.trim();
}
