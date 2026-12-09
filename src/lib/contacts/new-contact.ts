/**
 * The contact form's own rules (Contacts -> Add contact, the call card's
 * new caller, and editing on the customer page), kept pure so they are
 * tested.
 *
 * Most numbers are UAE mobiles, so a new contact's phone starts as
 * "+971 5": the person types the rest, or deletes the 5 or the whole
 * code for another number. `validateContactPhone` still decides what is
 * saved; these rules only keep the prefix out of the way.
 */
import { latinDigits } from '@/lib/contacts/digits';
import { validateContactPhone } from '@/lib/contacts/phone-validation';

/** What a new contact's phone field starts with. */
export const UAE_PHONE_PREFILL = '+971 5';

const compact = (value: string) => latinDigits(value).replace(/\s+/g, '');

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
  return compact(UAE_PHONE_PREFILL).startsWith(compact(value));
}

/**
 * A paste into a field that still holds only the prefill, or part of it.
 * `start`/`end` are the field's selection, where a plain paste lands.
 *
 * - A paste that completes what the field holds ("0 123 4567" after
 *   "+971 5", a landline after a "+971" kept on purpose) lands as usual.
 * - Otherwise a whole number of its own ("+44 …", "00971 …") replaces
 *   the prefix instead of landing after it.
 * - Otherwise, while the field still offers +971, a UAE number written
 *   locally ("050 123 4567", "04 123 4567") gets it.
 *
 * Null: let the paste happen as usual (also when nothing fits: the save
 * then says what is wrong with the number).
 */
export function phoneAfterPaste(
  current: string,
  pasted: string,
  start = current.length,
  end = current.length
): string | null {
  if (!isOnlyPhonePrefill(current)) return null;
  const text = latinDigits(pasted).trim();
  if (!text) return null;
  const landed = current.slice(0, start) + text + current.slice(end);
  if (validateContactPhone(landed).ok) return null;
  if (validateContactPhone(text).ok) return text;
  if (compact(current).startsWith('+971')) {
    const uae = validateContactPhone(`+971 ${text}`);
    if (uae.ok) return `+${uae.normalized}`;
  }
  return null;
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

/**
 * What the form refuses before it checks the number itself: a missing
 * name, then a missing phone. A new contact's bare "+971 5" (or what is
 * left of it) is no phone. Null: go on to `validatePhoneToSave`.
 */
export function contactFormMissing(form: {
  isEdit: boolean;
  savedName: string | null | undefined;
  name: string;
  phone: string;
}): 'name' | 'phone' | null {
  if (contactNameRequired(form.isEdit, form.savedName) && !form.name.trim())
    return 'name';
  if (!form.phone.trim() || (!form.isEdit && isOnlyPhonePrefill(form.phone)))
    return 'phone';
  return null;
}
