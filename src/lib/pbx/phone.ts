import { latinDigits } from '@/lib/contacts/digits';
import {
  validateContactPhone,
  withUaeCountryCode,
} from '@/lib/contacts/phone-validation';
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';

/**
 * A caller or callee number from the PBX, in the form contacts are
 * stored: digits only, international, no "+". `internal` marks a short
 * number (an extension, a ring group, a feature code), which is never a
 * customer and must not be matched against contacts.
 */
export type RemoteNumber =
  { internal: false; number: string } | { internal: true; number: string };

/** Extensions and short codes; anything longer is an outside number. */
const MAX_INTERNAL_DIGITS = 6;
export { latinDigits };

/**
 * A typed number search as the digits to find inside a stored number
 * (international, no "+"): a leading `00`, then one leading `0`, is how
 * a number is dialled, not part of what is stored. '' for only those
 * zeros: the empty search. When fewer than two digits would be left the
 * zeros stay (`001` is not a search for every 1). (Contact search, 193,
 * drops every leading zero in SQL.)
 */
export function numberSearchTerm(typed: string): string {
  const digits = latinDigits(typed).replace(/\D/g, '');
  if (/^0{0,2}$/.test(digits)) return '';
  const bare = digits.replace(/^00/, '').replace(/^0/, '');
  return bare.length >= 2 ? bare : digits;
}

/**
 * Like an inbound WhatsApp number, a trunk's caller ID is authoritative,
 * so nothing is refused: `validateContactPhone` only canonicalises (a
 * trunk 0 after the country code) when it accepts the number, and the
 * plain digits are kept when it does not. Null when there are no digits
 * at all ("anonymous", a withheld number).
 *
 * A national number (trunk 0, e.g. UAE "050 123 4567" or "04 123 4567")
 * takes `defaultCountry`; so does a bare UAE mobile ("50 123 4567"),
 * via the same `withUaeCountryCode` the CSV import uses.
 */
export function normalizeRemoteNumber(
  raw: string | null | undefined,
  { defaultCountry = '971' }: { defaultCountry?: string } = {}
): RemoteNumber | null {
  const text = latinDigits(raw ?? '');
  const digits = normalizePhone(text);
  if (!digits) return null;
  let intl: string;
  if (/^\D*\+/.test(text)) {
    // "+00971…" and "+050…": a 00 or a trunk 0 typed after the plus.
    const bare = digits.replace(/^00/, '');
    intl = bare.startsWith('0') ? defaultCountry + bare.slice(1) : bare;
  } else if (digits.startsWith('00')) intl = digits.slice(2);
  else if (digits.length <= MAX_INTERNAL_DIGITS)
    return { internal: true, number: digits };
  else if (digits.startsWith('0')) intl = defaultCountry + digits.slice(1);
  else if (defaultCountry === '971') intl = withUaeCountryCode(digits);
  else intl = digits;
  const checked = validateContactPhone(intl);
  return { internal: false, number: checked.ok ? checked.normalized : intl };
}

/** UAE shared-cost and toll-free numbers as dialled at home. */
const UAE_SERVICE = /^(?:600\d{6}|800\d{2,9})$/;

/**
 * A number a person typed (or a room holds) as the one the PBX may be
 * asked to dial: an internal number, a number the contact rules accept,
 * or a UAE 600/800 number; null for anything else. Unlike a trunk's
 * caller ID a typed number is not authoritative, and one kept in an odd
 * form would be looked up under another key than the customer's
 * do-not-contact stamp while the PBX still reaches them.
 */
export function dialableNumber(
  raw: string | null | undefined
): RemoteNumber | null {
  const n = normalizeRemoteNumber(raw);
  if (!n || n.internal) return n;
  return validateContactPhone(n.number).ok || UAE_SERVICE.test(n.number)
    ? n
    : null;
}

/**
 * The values to look a contact up by, exact form first: the number plus
 * the trunk-0 variants `phoneVariants` already retries sends with. A
 * miss on all of them falls back to `phonesMatch`, as
 * `findExistingContact` does.
 */
export function contactPhoneCandidates(normalized: string): string[] {
  return phoneVariants(normalizePhone(normalized));
}

/**
 * Every `contacts.phone_normalized` that is this number. The column is
 * the digits of the phone as it was typed (022: no country code added),
 * so an older contact may hold the national or the `00` form: the
 * inverse of `normalizeRemoteNumber`. For finding a contact, or a
 * do-not-contact stamp, by number; `contactPhoneCandidates` stays the
 * list `pbx_phone_variants` mirrors.
 */
export function storedPhoneCandidates(normalized: string): string[] {
  const digits = normalizePhone(normalized);
  const out = new Set(contactPhoneCandidates(digits));
  if (!digits) return [];
  out.add(`00${digits}`);
  const national = /^971(\d{7,})$/.exec(digits)?.[1];
  if (national) {
    out.add(`0${national}`);
    if (/^5\d{8}$/.test(national)) out.add(national);
  }
  // A 600/800 number is dialled, and saved, with and without 971.
  const service = digits.replace(/^971/, '');
  if (UAE_SERVICE.test(service)) {
    for (const s of [service, `0${service}`, `971${service}`]) out.add(s);
  }
  return [...out];
}
