/**
 * Masking for desk judgments: what text of a document may leave for Jev.
 *
 * Before any text leaves, passport numbers, Emirates ID numbers
 * (784-YYYY-NNNNNNN-C), IBANs (UAE `AE` + 21 digits, and any other
 * country's) and dates of birth are replaced by a placeholder; so is
 * everything the house redactor (lib/typesafe/redact.ts) already masks
 * (e-mail, phone, card and account numbers, labelled trade licence
 * numbers, any long digit run). Text only: no bytes ever leave.
 *
 * J8 (which value is the licence number / expiry / legal name) does not
 * need an exception: the code replaces each candidate span by a marker
 * (`[[L1]]`) BEFORE masking (spans.ts), so the model chooses by the
 * label beside a marker and never sees the value; the code copies the
 * chosen span itself.
 *
 * Smallest text that answers: callers clip before and after (`maskClip`).
 */
import { clip } from '@/lib/typesafe/checks/common';
import { normaliseDigits, redact } from '@/lib/typesafe/redact';

const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
/** dd/mm/yyyy, yyyy-mm-dd, 12 March 1985, March 12, 1985, 12-Mar-85 … */
const DATE = String.raw`(?:\d{1,4}[\s./-]+(?:\d{1,2}|${MONTH})[\s./-]+\d{2,4}|${MONTH}\s+\d{1,2},?\s+\d{4})`;
/** A labelled date of birth, English or Arabic, then the date itself. */
const DOB = new RegExp(
  String.raw`(\b(?:date\s+of\s+birth|birth\s*date|d\.?\s?o\.?\s?b\.?|born(?:\s+on)?)|تاريخ\s+الميلاد|تاريخ\s+الولادة|الميلاد)(\s*[:\-]?\s*)${DATE}`,
  'giu'
);
/** A passport number after its label, any letter/digit shape (6-12). */
const PASSPORT_LABELLED =
  /(\bpassport\s*(?:no\.?|number|num|#)?|رقم\s+الجواز|جواز\s+السفر(?:\s+رقم)?)(\s*[:\-]?\s*)[A-Z0-9]{6,12}\b/giu;

export interface MaskResult {
  text: string;
  counts: Record<string, number>;
}

/** Dates of birth only (spans.ts runs this before it looks for dates). */
export function maskDob(input: string): { text: string; n: number } {
  let n = 0;
  const text = normaliseDigits(input).replace(
    DOB,
    (_m, label: string, sep: string) => {
      n += 1;
      return `${label}${sep}[DOB]`;
    }
  );
  return { text, n };
}

export function maskForJudge(input: string): MaskResult {
  const dob = maskDob(input);
  let passports = 0;
  const pre = dob.text.replace(
    PASSPORT_LABELLED,
    (_m, label: string, sep: string) => {
      passports += 1;
      return `${label}${sep}[PASSPORT]`;
    }
  );
  const r = redact(pre);
  const counts = { ...r.counts };
  if (dob.n) counts.DOB = dob.n;
  if (passports) counts.PASSPORT = (counts.PASSPORT ?? 0) + passports;
  return { text: r.text, counts };
}

/** Clip, mask, clip again (masking normalises and can grow text). */
export function maskClip(text: string | null | undefined, max: number): string {
  if (!text) return '';
  return clip(maskForJudge(clip(text, max)).text, max);
}
