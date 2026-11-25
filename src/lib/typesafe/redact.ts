/**
 * PII redaction applied to every string before it leaves the process.
 * Order matters: longer, more specific identifiers are replaced first.
 *
 * Not redacted (disclosed in spec §9.2): personal and company names.
 */

import { bestCardSpan, bestIbanSpan } from '@/lib/memory/redact';
import { BLANK, JOINER, matchView } from '@/lib/text/disguise';
import { emailSpans } from '@/lib/text/linear';

const ND = /\p{Nd}/u;

/**
 * Folds every decimal digit to ASCII so the patterns below (ASCII `\d`)
 * see it: NFKC first (fullwidth and mathematical digits), then any other
 * Unicode decimal digit (Arabic-Indic, Extended Arabic-Indic, Devanagari,
 * Bengali, …). Unicode lays each script's digits out as a contiguous run
 * of ten starting at zero, so a digit's value is its distance from the
 * start of its run, modulo 10.
 */
export function normaliseDigits(text: string): string {
  const src = [...text.normalize('NFKC')];
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '٬') {
      out += ','; // Arabic thousands separator
      continue;
    }
    if (ch === '٫') {
      out += '.'; // Arabic decimal separator
      continue;
    }
    const cp = ch.codePointAt(0)!;
    if (cp > 127 && ND.test(ch)) {
      let zero = cp;
      while (ND.test(String.fromCodePoint(zero - 1))) zero--;
      out += String((cp - zero) % 10);
      continue;
    }
    out += ch;
  }
  return out;
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

// EID, CARD and PHONE_* are also lib/kb/sensitive.ts's, whose kinds are a
// copy of migration 158: leave them. The wider rules below are redact()'s.
// The patterns are global, so they carry lastIndex: other modules use them
// through matchAll / replace (which reset it), never .test().
// Separators people type inside numbers: space, dot, dash, slash, parentheses.
// Emirates ID: 784-YYYY-NNNNNNN-N
export const EID = /(?<!\d)784[\s.\-/]*\d{4}[\s.\-/]*\d{7}[\s.\-/]*\d(?!\d)/g;
// UAE IBAN: AE + 2 check digits + 19 digits; spaces or dashes allowed
export const IBAN_AE = /\bAE[\s\-]?\d{2}(?:[\s\-]?\d){19}(?!\d)/gi;
// Any other IBAN-shaped token (foreign accounts), any case; must contain ≥ 8 digits
export const IBAN_OTHER = /\b[A-Z]{2}\d{2}(?:[\s\-]?[A-Z0-9]){11,30}\b/gi;
// Card candidates: 13–19 digits with up to 3 separators between digits; Luhn-checked
export const CARD = /(?<!\d)(?:\d[\s.\-/]{0,3}){12,18}\d(?!\d)/g;
// UAE phone numbers (+971 / 00971 / 971 / local 0-prefixed, optional parentheses)
export const PHONE_UAE =
  // No '/' here: this runs before the date exemption, and "27/09/2026 10"
  // would read as a landline. Slashed numbers are caught by LONG_DIGITS.
  /(?<!\d)(?:(?:\+|00)?971[\s.\-]*(?:\(0\)[\s.\-]*)?|\(?0)(?:5\d|[2-9])\)?(?:[\s.\-]*\d){7}(?!\d)/g;
// Other international numbers: +CC then groups (checked for 8–15 digits)
export const PHONE_INTL =
  /\+\s?\d{1,3}[\s.\-]*(?:\(?\d{1,4}\)?[\s.\-]*){1,5}\d{2,4}(?!\d)/g;
const EMAIL_LOCAL = /^[\p{L}\p{N}._%+-]$/u;
const EMAIL_DOMAIN = /[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/uy;

// --- redact()'s rules, over the matching view (lib/text/disguise.ts) ------
// Any digit may be split from the next by a few characters that are not
// letters or digits. Every quantifier is bounded: the view is outside text.
const J = JOINER;
const EID_WIDE = new RegExp(
  `(?<!\\d)7${J}{0,5}8${J}{0,5}4(?:${J}{0,5}\\d){12}(?!\\d)`,
  'gu'
);
const IBAN_AE_WIDE = new RegExp(
  `(?<![A-Za-z0-9])A${J}{0,3}E(?:${J}{0,4}\\d){21}(?!\\d)`,
  'giu'
);
/** Checksummed (bestIbanSpan): the joiners are too loose without it. */
const IBAN_WIDE = new RegExp(
  `(?<![A-Za-z0-9])[A-Z]{2}\\d{2}(?:${J}{0,3}[A-Z0-9]){11,30}(?![A-Z0-9])`,
  'giu'
);
const CARD_WIDE = new RegExp(`\\d(?:${J}{0,4}\\d){12,40}`, 'gu');
// Values after an explicit label.
const LABEL_SEP = String.raw`(?:[:\-=.,#|]\s*)?`;
const VALUE = `\\d(?:${J}{0,3}\\d){5,30}`;
const ACCOUNT = new RegExp(
  `(\\b(?:account|acct|a\\/c))\\s*(?:(?:no\\.?|number|num|#)\\s*)?(?:is\\s*)?${LABEL_SEP}(${VALUE})`,
  'giu'
);
const ACCOUNT_AR = new RegExp(
  `(رقم الحساب|حساب رقم|رقم حسابي)\\s*${LABEL_SEP}(${VALUE})`,
  'gu'
);
// Trade licence numbers; the value must contain a digit.
const LICENCE =
  /(\btrade\s+licen[cs]e|\blicen[cs]e|\bTL|رخصة تجارية|رخصة)\s*(?:(?:no\.?|number|#|is|رقم)\s*)?(?:[:\-]\s*)?(?=[A-Z0-9-]{0,200}\d)[A-Z0-9-]{5,}/gi;
const LICENCE_SPLIT = new RegExp(
  `(\\btrade\\s+licen[cs]e|\\blicen[cs]e|\\bTL|رخصة تجارية|رخصة)\\s*(?:(?:no\\.?|number|#|is|رقم)\\s*)?${LABEL_SEP}((?:[A-Z]{1,5}${J}{1,2})?\\d(?:${J}{0,3}\\d){4,20})`,
  'giu'
);
const PASSPORT = new RegExp(
  `(\\bpassport|جواز(?: السفر| سفر)?)\\s*(?:(?:no\\.?|number|num|#|is|رقم)\\s*)?${LABEL_SEP}([A-Z]{1,2}(?:${J}{0,3}\\d){6,9}|\\d(?:${J}{0,3}\\d){6,8})(?!\\d)`,
  'giu'
);
// Passport / document numbers: 1–2 letters + 6–8 digits
const DOC_NO = /\b[A-Za-z]{1,2}\d{6,8}\b/g;
// Phones, with the separators people type. No '/' or ':' (dates, times):
// the long-number rule takes those.
const PS = String.raw`(?:[\s.\-_|·]|,(?!\s))`;
const PHONE_UAE_WIDE = new RegExp(
  `(?<!\\d)(?:(?:\\+|00)?971${PS}*(?:\\(0\\)${PS}*)?|\\(?0)(?:5${PS}?\\d|[2-9])\\)?(?:${PS}*\\d){7}(?!\\d)`,
  'g'
);
const PHONE_INTL_WIDE = new RegExp(
  `\\+\\s?\\d{1,3}${PS}*(?:\\(?\\d{1,4}\\)?${PS}*){1,5}\\d{2,4}(?!\\d)`,
  'g'
);
// Safety net: 9 digits or more, up to 3 joiners between them. A comma or
// semicolon with a space after it lists numbers ("500, 1000, 2000") and
// breaks the run. Dates, times and amounts are exempt (benignSpans).
const NET_JOIN = `(?:(?![,;]\\s)${J}){0,3}`;
const RUN_9 = new RegExp(`\\d(?:${NET_JOIN}\\d){8,}`, 'gu');

// One amount is at most 9 integer digits; up to 11 when it is grouped in
// threes by commas, or by spaces and round ("1 500 000 000"). Nothing
// longer: an account number beside "AED" must not read as an amount.
const COMMAS = String.raw`(?:[1-9]\d{0,2}(?:,\d{3}){1,2}|[1-9]\d?(?:,\d{3}){3})`;
const DECIMALS = String.raw`(?:\.\d{1,3})?`;
const NOT_LONGER = String.raw`(?!\d|[,.]\d)`;
const LOOSE = String.raw`(?:\d{1,3}(?:\s\d{3}){1,2}|\d{1,2}(?:\s\d{3}){2}\s000|\d{1,9})`;
const CURRENCY = String.raw`(?:aed|dhs?\.?|dirhams?|درهم)`;
// An ungrouped or space-grouped amount is the whole number it stands in:
// more digits on its other side make it part of something longer.
const CURRENCY_BEFORE = new RegExp(
  `(?<![\\p{L}\\p{N}])${CURRENCY}\\s*(?:${COMMAS}${DECIMALS}${NOT_LONGER}|${LOOSE}${DECIMALS}(?!${NET_JOIN}\\d))`,
  'giu'
);
const CURRENCY_AFTER = new RegExp(
  `(?<!\\d${NET_JOIN})${LOOSE}${DECIMALS}\\s*${CURRENCY}(?![\\p{L}\\p{N}])`,
  'giu'
);
const GROUPED = new RegExp(
  `(?<![\\d.,])${COMMAS}${DECIMALS}${NOT_LONGER}`,
  'g'
);
const TIME = /(?<![\d:.])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\d:])/g;

/** Spans that look like dates, times or amounts — shared by every rule. */
function benignSpans(t: string): [number, number][] {
  const spans: [number, number][] = [];
  const add = (re: RegExp) => {
    for (const m of t.matchAll(re))
      spans.push([m.index!, m.index! + m[0].length]);
  };
  add(
    /\b(?:19|20)\d{2}[./-](?:0?[1-9]|1[0-2])[./-](?:0?[1-9]|[12]\d|3[01])\b/g
  ); // 2026-09-27, 2026/09/27
  add(
    /\b(?:0?[1-9]|[12]\d|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:(?:19|20)\d{2}|\d{2})\b/g
  ); // 27.09.2026, 27/9/26
  add(TIME);
  add(GROUPED); // 1,500,000
  add(CURRENCY_BEFORE); // AED 150 000 000
  add(CURRENCY_AFTER); // 150000000 AED
  // Sorted and merged, so digitsOutside can walk them once per match.
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}
/** Digits of text[s,e) that fall outside every benign span. */
function digitsOutside(
  t: string,
  spans: [number, number][],
  s: number,
  e: number
): number {
  let n = 0;
  // The first span that ends after s (a binary search: there can be
  // thousands of spans and of matches in one text).
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]![1] > s) hi = mid;
    else lo = mid + 1;
  }
  for (let i = s; i < e; i++) {
    while (lo < spans.length && spans[lo]![1] <= i) lo++;
    const c = t.charCodeAt(i);
    if (c >= 48 && c <= 57 && !(lo < spans.length && i >= spans[lo]![0])) n++;
  }
  return n;
}

const digitsOf = (s: string) => s.replace(/\D/g, '');

export interface RedactionResult {
  text: string;
  counts: Record<string, number>;
}

interface Span {
  start: number;
  end: number;
  kind: string;
  token: string;
}
type Range = readonly [number, number];

/** Every identifier in a matching view, left to right. A found span is
 *  blanked in place, so a later rule neither reads it nor moves. */
function findSpans(view: string): Span[] {
  let t = view;
  const out: Span[] = [];
  const claim = (kind: string, found: readonly Range[], token?: string[]) => {
    const parts: string[] = [];
    let at = 0;
    found.forEach(([start, end], i) => {
      out.push({ start, end, kind, token: token?.[i] ?? `[${kind}]` });
      parts.push(t.slice(at, start), BLANK.repeat(end - start));
      at = end;
    });
    if (at > 0) t = parts.join('') + t.slice(at);
  };
  const take = (
    kind: string,
    re: RegExp,
    ok: (m: RegExpMatchArray) => boolean | Range = () => true,
    token?: (m: RegExpMatchArray) => string
  ) => {
    const found: Range[] = [];
    const tokens: string[] = [];
    for (const m of t.matchAll(re)) {
      const r = ok(m);
      if (!r) continue;
      found.push(
        r === true
          ? [m.index!, m.index! + m[0].length]
          : [m.index! + r[0], m.index! + r[1]]
      );
      if (token) tokens.push(token(m));
    }
    claim(kind, found, token ? tokens : undefined);
  };

  claim('EMAIL', emailSpans(t, EMAIL_LOCAL, EMAIL_DOMAIN));
  take('EID', EID_WIDE);
  take('IBAN', IBAN_AE_WIDE);
  take('IBAN', IBAN_OTHER, (m) => digitsOf(m[0]).length >= 8);
  take(
    'IBAN',
    IBAN_WIDE,
    (m) => bestIbanSpan(m[0].replace(/[^A-Za-z0-9]/g, ' ')) ?? false
  );
  const card = (v: string) => {
    const d = digitsOf(v);
    return d.length >= 13 && d.length <= 19 && luhnValid(d);
  };
  take('CARD', CARD, (m) => card(m[0]));
  take(
    'CARD',
    CARD_WIDE,
    (m) => card(m[0]) || (bestCardSpan(m[0].replace(/[^0-9]/g, ' ')) ?? false)
  );

  let benign = benignSpans(t);
  /** A labelled value that is not just a date or an amount. */
  const labelled = (m: RegExpMatchArray) => {
    // "N1,234,567" is no amount: none starts with a letter.
    if (/^[A-Z]/i.test(m[2]!)) return true;
    const end = m.index! + m[0].length;
    return digitsOutside(t, benign, end - m[2]!.length, end) >= 5;
  };
  const keepLabel = (m: RegExpMatchArray, kind: string) => `${m[1]} [${kind}]`;
  take('ACCOUNT', ACCOUNT, labelled, () => 'account [ACCOUNT]');
  take('ACCOUNT', ACCOUNT_AR, labelled, () => 'رقم الحساب [ACCOUNT]');
  take('PASSPORT', PASSPORT, labelled, (m) => keepLabel(m, 'DOC'));
  const notInDate = (m: RegExpMatchArray) => {
    const at = m.index! + m[0].search(/\d/);
    return digitsOutside(t, benign, at, at + 1) === 1;
  };
  take('PHONE', PHONE_UAE_WIDE, notInDate);
  take('PHONE', PHONE_INTL_WIDE, (m) => {
    const n = digitsOf(m[0]).length;
    return n >= 8 && n <= 15;
  });
  take('LICENCE', LICENCE, undefined, (m) => keepLabel(m, 'LICENCE'));
  take('LICENCE', LICENCE_SPLIT, labelled, (m) => keepLabel(m, 'LICENCE'));
  take('DOC', DOC_NO);
  benign = benignSpans(t);
  take('NUMBER', RUN_9, (m) => {
    const at = m.index!;
    return digitsOutside(t, benign, at, at + m[0].length) >= 9;
  });
  return out.sort((a, b) => a.start - b.start);
}

/** `spans` (of `view`) replaced in the text the view was made of. */
function replaceSpans(
  input: string,
  view: { from: number[]; to: number[] },
  spans: readonly Span[]
): string {
  const parts: string[] = [];
  let at = 0;
  for (const s of spans) {
    const start = Math.max(view.from[s.start]!, at);
    parts.push(input.slice(at, start), s.token);
    at = Math.max(view.to[s.end - 1]!, start);
  }
  return parts.join('') + input.slice(at);
}

const MAX_PASSES = 4;

/**
 * Identifiers replaced in the text as it was typed. Repeated until nothing
 * is found (a replacement can bring two pieces together), so the leak
 * check never refuses what this returns.
 */
export function redact(input: string): RedactionResult {
  const counts: Record<string, number> = {};
  let text = input;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const view = matchView(text);
    const spans = findSpans(view.text);
    if (spans.length === 0) return { text, counts };
    for (const s of spans) {
      const kind = s.kind === 'PASSPORT' ? 'DOC' : s.kind;
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    text = replaceSpans(text, view, spans);
  }
  const rest = matchView(text);
  if (findSpans(rest.text).length > 0)
    text = rest.text.replace(/[\p{N}@]/gu, '#');
  return { text, counts };
}

/** Runs of 9 digits or more, however they are split, as `token`
 *  (lib/kb/learn.ts); dates, times and amounts stay. */
export function maskLongRuns(text: string, token: string): string {
  const view = matchView(text);
  const benign = benignSpans(view.text);
  const spans: Span[] = [];
  for (const m of view.text.matchAll(RUN_9)) {
    const start = m.index!;
    const end = start + m[0].length;
    if (digitsOutside(view.text, benign, start, end) >= 9)
      spans.push({ start, end, kind: 'NUMBER', token });
  }
  return spans.length > 0 ? replaceSpans(text, view, spans) : text;
}

/** Deep-redacts every string inside a JSON-like value. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value).text as unknown as T;
  if (Array.isArray(value))
    return value.map((v) => redactDeep(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}

/**
 * Runtime assertion used before every call: true if anything `redact`
 * would replace is in the text — at least as strict as the redactor, so a
 * text that skipped it is withheld, and one that passed it never is.
 */
export function containsRawIdentifier(text: string): boolean {
  return findSpans(matchView(text).text).length > 0;
}

const LETTER = /\p{L}/u;
const ARABIC = /\p{Script=Arabic}/u;
const LATIN = /\p{Script=Latin}/u;
/** Tatweel stretches Arabic words ("مـــرحـــبـــا"); it is script Common. */
const TATWEEL = '\u0640';
/**
 * Letters Urdu and Persian use and Arabic does not (پ چ ژ گ are also Gulf
 * dialect spellings, so they alone are not enough). Arabic-script text
 * where these make up a tenth of the letters is not Arabic, and must not
 * act once Arabic has been calibrated.
 */
const URDU_PERSIAN =
  /[\u06A9\u06AF\u06BA\u06BE\u06C1\u06C3\u06CC\u06D2\u06D3\u0679\u0688\u0691\u067E\u0686\u0698]/u;

/**
 * Rough language tag: decides language shadowing and labels the log.
 * `other` is any other script (Devanagari, Malayalam, Cyrillic, CJK…)
 * making up a fifth or more of the letters — languages no calibration
 * has covered. `unknown` is text with no letters at all.
 */
export function detectLanguage(
  text: string
): 'en' | 'ar' | 'mixed' | 'other' | 'unknown' {
  let ar = 0;
  let la = 0;
  let other = 0;
  let urdu = 0;
  for (const ch of text) {
    if (ch === TATWEEL || !LETTER.test(ch)) continue;
    if (ARABIC.test(ch)) {
      ar++;
      if (URDU_PERSIAN.test(ch)) urdu++;
    } else if (LATIN.test(ch)) la++;
    else other++;
  }
  const letters = ar + la + other;
  if (letters === 0) return 'unknown';
  if (other / letters >= 0.2 || urdu / letters >= 0.1) return 'other';
  if (ar > 0 && la > 0) {
    const share = ar / (ar + la);
    if (share > 0.8) return 'ar';
    if (share < 0.2) return 'en';
    return 'mixed';
  }
  return ar > 0 ? 'ar' : 'en';
}
