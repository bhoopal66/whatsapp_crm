import {
  callingCodeOf,
  validateContactPhone,
} from '@/lib/contacts/phone-validation';
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';

// Lives here rather than in `whatsapp/phone-utils`, which
// `phone-validation` imports: the numbering plan decides whether a
// number carries a country code.

/** A national number typed without its country code has at most 10 digits. */
const MAX_LOCAL_DIGITS = 10;

/** Digits only, the "00" international prefix dropped. */
function internationalDigits(phone: string): string {
  const digits = normalizePhone(phone);
  return digits.startsWith('00') ? digits.slice(2) : digits;
}

/**
 * True for a number stored without its country code ("050 123 0043",
 * "50 123 0043", "98765 43210").
 */
export function isLocalPhone(phone: string): boolean {
  const digits = internationalDigits(phone);
  if (!digits) return false;
  if (digits.startsWith('0')) return true;
  return digits.length <= MAX_LOCAL_DIGITS && !validateContactPhone(digits).ok;
}

/** An international number without the trunk 0 after its country code. */
function withoutTrunkZero(phone: string): string {
  const digits = internationalDigits(phone);
  const checked = validateContactPhone(digits);
  if (checked.ok) return checked.normalized;
  // The gateway's numbers may break the entry rules.
  const code = callingCodeOf(digits);
  return code && digits[code.length] === '0'
    ? code + digits.slice(code.length + 1)
    : digits;
}

/** Where a number typed without a country code is (the company's country). */
const HOME_CALLING_CODE = '971';

/**
 * Whether a number stored without its country code is this international
 * line. It is a home number, whole: never "the last 8 digits are the same",
 * which any country has a number for (+1 xx0 523 4567 ends like 050 523
 * 4567), so a stranger's message was filed as the customer's own. A
 * ten-digit number with no trunk 0 may be another country's mobile typed
 * in full ("98765 43210" is +91 98765 43210).
 */
function localIsLine(local: string, international: string): boolean {
  const digits = internationalDigits(local);
  const national = digits.replace(/^0+/, '');
  if (national.length < 7) return false;
  const line = withoutTrunkZero(international);
  // "0971 50 …": the whole number after one stray 0.
  if (line === HOME_CALLING_CODE + national || line === national) return true;
  if (digits !== national || national.length !== MAX_LOCAL_DIGITS) return false;
  const code = callingCodeOf(line);
  return !!code && line === code + national;
}

/**
 * Whether two phone numbers are the same line. Two international numbers
 * match only when equal, or equal but for the trunk 0 after the country
 * code ("370063949836" and "37063949836"): +971 50 123 4567 and
 * +966 50 123 4567 share their last 8 digits and are two people. A number
 * with no country code is compared as `localIsLine`, which is a guess:
 * callers accept it only when exactly one contact matches.
 */
export function phonesMatch(phone1: string, phone2: string): boolean {
  const n1 = normalizePhone(phone1);
  const n2 = normalizePhone(phone2);
  if (n1 === n2) return true;
  if (n1.length < 8 || n2.length < 8) return false;
  const local1 = isLocalPhone(n1);
  const local2 = isLocalPhone(n2);
  if (local1 && local2) {
    return (
      internationalDigits(n1).replace(/^0+/, '') ===
      internationalDigits(n2).replace(/^0+/, '')
    );
  }
  if (local1) return localIsLine(n1, n2);
  if (local2) return localIsLine(n2, n1);
  return withoutTrunkZero(n1) === withoutTrunkZero(n2);
}

/**
 * The ways a number may already be stored, for a look-up by exact
 * `phone_normalized`. A 971 number may sit with a trunk 0, without its
 * country code, or typed with "00"; the same `phonesMatch` that inbound
 * matching uses keeps only the forms that are this line. Any other
 * country gives its exact form: a local "05..." could as well be Saudi.
 */
export function storedForms(normalized: string): string[] {
  if (!normalized.startsWith('971')) return [normalized];
  const rest = normalized.slice(3);
  const forms = [
    normalized,
    rest,
    `0${rest}`,
    `9710${rest}`,
    `00971${rest}`,
    `009710${rest}`,
  ];
  return [...new Set(forms)].filter(
    (form) => form === normalized || phonesMatch(form, normalized)
  );
}

/**
 * The way back from `storedForms`: the international numbers a stored one
 * may be, for a look-up by exact WhatsApp id. One saved without its country
 * code is a home number, as for `phonesMatch`, which keeps only the forms
 * that are this line.
 */
export function internationalForms(stored: string): string[] {
  const digits = internationalDigits(stored);
  const national = digits.replace(/^0+/, '');
  const forms = [
    ...phoneVariants(digits),
    HOME_CALLING_CODE + national,
    // "0971 50 …": the whole number after one stray 0.
    ...(national.startsWith(HOME_CALLING_CODE) ? [national] : []),
  ];
  return [...new Set(forms)].filter((form) => phonesMatch(form, stored));
}
