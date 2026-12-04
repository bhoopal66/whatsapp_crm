/**
 * What a customer document's text looks like: which kinds of document it
 * may be and which of the details that kind needs were found. Rules only
 * (no AI), so it is the same answer every time and it is tested. The
 * reader (tick.ts) stores the found values and the missing names; Jev
 * (checks/doc-read.ts) sees the names only, never the values.
 *
 * The text is OCR output: letters may be split by spaces, digits may be
 * Arabic-Indic, labels may be bilingual. Every pattern runs over
 * `normaliseDigits(text)` (Western digits, NFKC) and is forgiving about
 * separators. A value is clipped to `FIELD_VALUE_MAX`.
 */
import { normaliseDigits } from '@/lib/typesafe/redact';

export const DOC_TYPES = [
  'emirates_id',
  'passport',
  'trade_licence',
  'bank_statement',
  'visa',
] as const;
export type DocType = (typeof DOC_TYPES)[number];

/** Every detail the reader knows how to find. */
export const FIELD_NAMES = [
  'id_number',
  'name',
  'nationality',
  'expiry_date',
  'passport_number',
  'surname',
  'given_names',
  'date_of_birth',
  'licence_number',
  'company_name',
  'account_or_iban',
  'period',
  'bank_name',
  'file_number',
] as const;
export type FieldName = (typeof FIELD_NAMES)[number];

/** The details a document of each kind must show to be of use. */
export const REQUIRED_FIELDS: Readonly<Record<DocType, readonly FieldName[]>> =
  {
    emirates_id: ['id_number', 'name', 'nationality', 'expiry_date'],
    passport: [
      'passport_number',
      'surname',
      'given_names',
      'date_of_birth',
      'expiry_date',
    ],
    trade_licence: ['licence_number', 'company_name', 'expiry_date'],
    bank_statement: ['account_or_iban', 'period', 'bank_name'],
    visa: ['file_number', 'name', 'expiry_date'],
  };

/** How each kind is described to Jev (no customer data). */
export const DOC_TYPE_DESCRIPTIONS: Readonly<Record<DocType, string>> = {
  emirates_id: 'a UAE Emirates ID card (the national identity card)',
  passport: 'a passport data page',
  trade_licence: 'a UAE trade licence or commercial licence',
  bank_statement: 'a bank account statement',
  visa: 'a UAE residence visa or entry permit',
};

export const FIELD_VALUE_MAX = 120;

export interface Detection {
  /** Kinds it may be, most likely first; empty when nothing matched. */
  candidates: DocType[];
  /** Found details, by name. */
  fields: Partial<Record<FieldName, string>>;
  /** The first candidate's required details that were not found. */
  missing: FieldName[];
}

const DATE =
  '(?:\\d{1,2}[\\s./-]{1,3}(?:\\d{1,2}|[A-Za-z]{3,9})[\\s./-]{1,3}\\d{2,4}|\\d{4}[\\s./-]\\d{1,2}[\\s./-]\\d{1,2})';
const SEP = '\\s*[:：\\-–/]?\\s*';

const clip = (s: string) =>
  s.replace(/\s+/g, ' ').trim().slice(0, FIELD_VALUE_MAX);

/** The text after a label on the same line, or null. */
function afterLabel(text: string, label: string): string | null {
  const m = new RegExp(`(?:${label})${SEP}([^\\n]{2,80})`, 'iu').exec(text);
  if (!m) return null;
  const v = clip(m[1].replace(/^[:：\-–/\s]+/, ''));
  return v.length >= 2 ? v : null;
}

/** A date after a label (within a few characters), or null. */
function dateAfter(text: string, label: string): string | null {
  const m = new RegExp(`(?:${label})[^\\n\\d]{0,24}(${DATE})`, 'iu').exec(text);
  return m ? clip(m[1]) : null;
}

// ---------------------------------------------------------- MRZ (TD3)

interface Mrz {
  passportNumber: string;
  surname: string;
  givenNames: string;
  nationality: string;
  dateOfBirth: string;
  expiryDate: string;
}

/** YYMMDD as YYYY-MM-DD; a birth year above this year's two digits is 19xx. */
function mrzDate(yymmdd: string, birth: boolean, now = new Date()): string {
  const yy = Number(yymmdd.slice(0, 2));
  const cut = now.getUTCFullYear() % 100;
  const century = birth ? (yy > cut ? 1900 : 2000) : 2000;
  return `${century + yy}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
}

/** A passport's machine-readable zone, when both lines are found. */
export function parseMrz(text: string, now = new Date()): Mrz | null {
  const lines = text
    .toUpperCase()
    .split(/\n/)
    .map((l) => l.replace(/[\s«]/g, '').replace(/[‹〈]/g, '<'));
  for (let i = 0; i < lines.length - 1; i++) {
    const one = /^P[<A-Z]([A-Z<]{3})([A-Z<]{2,})$/.exec(lines[i]);
    if (!one) continue;
    const two = /^([A-Z0-9<]{9})\d([A-Z<]{3})(\d{6})\d[MFX<](\d{6})\d/.exec(
      lines[i + 1]
    );
    if (!two) continue;
    const [surname, given = ''] = one[2].split('<<');
    const words = (s: string) => s.split('<').filter(Boolean).join(' ');
    return {
      passportNumber: two[1].replace(/</g, ''),
      surname: words(surname),
      givenNames: words(given),
      nationality: two[2].replace(/</g, ''),
      dateOfBirth: mrzDate(two[3], true, now),
      expiryDate: mrzDate(two[4], false, now),
    };
  }
  return null;
}

// ---------------------------------------------------------- per kind

const UAE_BANKS = [
  'Emirates NBD',
  'Emirates Islamic',
  'First Abu Dhabi Bank',
  'Abu Dhabi Commercial Bank',
  'Abu Dhabi Islamic Bank',
  'Dubai Islamic Bank',
  'Mashreq',
  'RAKBANK',
  'National Bank of Ras Al Khaimah',
  'Commercial Bank of Dubai',
  'National Bank of Fujairah',
  'Ajman Bank',
  'Sharjah Islamic Bank',
  'United Arab Bank',
  'HSBC',
  'Standard Chartered',
  'Citibank',
  'ADCB',
  'ADIB',
  'FAB',
  'ENBD',
  'CBD',
  'NBF',
  'DIB',
];

const KEYWORDS: Readonly<Record<DocType, RegExp[]>> = {
  emirates_id: [
    /identity\s*card/i,
    /emirates\s*id/i,
    /resident\s*identity/i,
    /بطاقة\s*الهوية/u,
    /784[\s-]?\d{4}[\s-]?\d{7}[\s-]?\d/,
  ],
  passport: [
    /passport/i,
    /جواز\s*(?:ال)?سفر/u,
    /^P[<A-Z][A-Z<]{3}/im,
    /type\s*\/?\s*code/i,
  ],
  trade_licence: [
    /trade\s*licen[cs]e/i,
    /commercial\s*licen[cs]e/i,
    /رخصة\s*تجارية/u,
    /economic\s*development/i,
    /licen[cs]e\s*(?:no|number|#)/i,
  ],
  bank_statement: [
    /statement\s*of\s*account/i,
    /account\s*statement/i,
    /bank\s*statement/i,
    /كشف\s*حساب/u,
    /opening\s*balance|closing\s*balance/i,
    /\bAE\d{2}(?:\s?\d{4}){4}\s?\d{3}\b/,
  ],
  visa: [
    /residence\s*visa/i,
    /entry\s*permit/i,
    /residence\s*permit/i,
    /إقامة/u,
    /file\s*(?:no|number)/i,
  ],
};

type Finder = (text: string, now: Date) => Partial<Record<FieldName, string>>;

const FIND: Readonly<Record<DocType, Finder>> = {
  emirates_id(text) {
    const out: Partial<Record<FieldName, string>> = {};
    const id = /784[\s-]?\d{4}[\s-]?\d{7}[\s-]?\d/.exec(text);
    if (id) {
      const d = id[0].replace(/\D/g, '');
      out.id_number = `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7, 14)}-${d.slice(14)}`;
    }
    const name = afterLabel(text, 'name|الاسم');
    if (name) out.name = name;
    const nat = afterLabel(text, 'nationality|الجنسية');
    if (nat) out.nationality = nat;
    const exp = dateAfter(
      text,
      'expiry\\s*date|date\\s*of\\s*expiry|expiry|valid\\s*until|تاريخ\\s*الانتهاء'
    );
    if (exp) out.expiry_date = exp;
    return out;
  },
  passport(text, now) {
    const out: Partial<Record<FieldName, string>> = {};
    const mrz = parseMrz(text, now);
    if (mrz) {
      if (mrz.passportNumber) out.passport_number = mrz.passportNumber;
      if (mrz.surname) out.surname = mrz.surname;
      if (mrz.givenNames) out.given_names = mrz.givenNames;
      if (mrz.nationality) out.nationality = mrz.nationality;
      out.date_of_birth = mrz.dateOfBirth;
      out.expiry_date = mrz.expiryDate;
      return out;
    }
    const num =
      /passport\s*(?:no|number|#)\.?\s*[:：]?\s*([A-Z0-9]{6,9})\b/i.exec(text);
    if (num) out.passport_number = num[1].toUpperCase();
    const sur = afterLabel(text, 'surname');
    if (sur) out.surname = sur;
    const given = afterLabel(text, 'given\\s*names?');
    if (given) out.given_names = given;
    const dob = dateAfter(text, 'date\\s*of\\s*birth|birth\\s*date');
    if (dob) out.date_of_birth = dob;
    const exp = dateAfter(text, 'date\\s*of\\s*expiry|expiry\\s*date|expiry');
    if (exp) out.expiry_date = exp;
    return out;
  },
  trade_licence(text) {
    const out: Partial<Record<FieldName, string>> = {};
    const num =
      /licen[cs]e\s*(?:no|number|#)\.?\s*[:：]?\s*([A-Z0-9][A-Z0-9\-/]{3,19})/i.exec(
        text
      );
    if (num) out.licence_number = num[1];
    const company = afterLabel(
      text,
      'trade\\s*name|company\\s*name|name\\s*of\\s*(?:the\\s*)?company|legal\\s*name|الاسم\\s*التجاري'
    );
    if (company) out.company_name = company;
    const exp = dateAfter(
      text,
      'expiry\\s*date|date\\s*of\\s*expiry|expiry|valid\\s*until|تاريخ\\s*الانتهاء'
    );
    if (exp) out.expiry_date = exp;
    return out;
  },
  bank_statement(text) {
    const out: Partial<Record<FieldName, string>> = {};
    const iban = /\bAE\d{2}(?:\s?\d{4}){4}\s?\d{3}\b/.exec(text);
    const acct =
      /account\s*(?:no|number|#)\.?\s*[:：]?\s*(\d[\d\- ]{6,22}\d)/i.exec(text);
    if (iban) out.account_or_iban = iban[0].replace(/\s/g, '');
    else if (acct) out.account_or_iban = acct[1].replace(/\s/g, '');
    const period = new RegExp(
      `(?:from|period)[^\\n\\d]{0,20}(${DATE})\\s*(?:to|-|–|until)\\s*(${DATE})`,
      'i'
    ).exec(text);
    if (period) out.period = clip(`${period[1]} to ${period[2]}`);
    const bank = UAE_BANKS.find((b) =>
      new RegExp(`\\b${b.replace(/\s+/g, '\\s*')}\\b`, 'i').test(text)
    );
    if (bank) out.bank_name = bank;
    return out;
  },
  visa(text) {
    const out: Partial<Record<FieldName, string>> = {};
    const file = /file\s*(?:no|number)\.?\s*[:：]?\s*([\d/]{6,20})/i.exec(text);
    if (file) out.file_number = file[1];
    const name = afterLabel(text, 'full\\s*name|name|الاسم');
    if (name) out.name = name;
    const exp = dateAfter(
      text,
      'expiry\\s*date|date\\s*of\\s*expiry|expiry|valid\\s*until|تاريخ\\s*الانتهاء'
    );
    if (exp) out.expiry_date = exp;
    return out;
  },
};

/**
 * The kinds the text may be and, for the most likely one, the details
 * found and missing. Kinds are scored by keyword hits plus required
 * details found; a kind with no keyword hit is never a candidate.
 */
export function detectFields(raw: string, now = new Date()): Detection {
  const text = normaliseDigits(raw ?? '');
  const scored: { type: DocType; score: number; found: number }[] = [];
  const found: Partial<Record<DocType, Partial<Record<FieldName, string>>>> =
    {};
  for (const type of DOC_TYPES) {
    const hits = KEYWORDS[type].filter((re) => re.test(text)).length;
    if (hits === 0) continue;
    const f = FIND[type](text, now);
    found[type] = f;
    const req = REQUIRED_FIELDS[type].filter((n) => f[n] !== undefined).length;
    scored.push({ type, score: hits * 2 + req, found: req });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score || DOC_TYPES.indexOf(a.type) - DOC_TYPES.indexOf(b.type)
  );
  const candidates = scored.map((s) => s.type);
  const top = candidates[0];
  if (!top) return { candidates, fields: {}, missing: [] };
  const fields = found[top] ?? {};
  return {
    candidates,
    fields,
    missing: REQUIRED_FIELDS[top].filter((n) => fields[n] === undefined),
  };
}

/**
 * The details found for a given kind, and its required ones missing:
 * used when Jev names a kind other than the rules' first candidate.
 */
export function fieldsFor(
  type: DocType,
  raw: string,
  now = new Date()
): { fields: Partial<Record<FieldName, string>>; missing: FieldName[] } {
  const fields = FIND[type](normaliseDigits(raw ?? ''), now);
  return {
    fields,
    missing: REQUIRED_FIELDS[type].filter((n) => fields[n] === undefined),
  };
}

/**
 * Every value any kind's rules find in the text, whatever the kind: what
 * must be masked before the text goes to Jev.
 */
export function allFieldValues(raw: string, now = new Date()): string[] {
  const text = normaliseDigits(raw ?? '');
  const out = new Set<string>();
  for (const type of DOC_TYPES)
    for (const v of Object.values(FIND[type](text, now)))
      if (typeof v === 'string' && v.trim() !== '') out.add(v);
  const mrz = parseMrz(text, now);
  if (mrz) for (const v of Object.values(mrz)) if (v.trim() !== '') out.add(v);
  return [...out];
}

export function isDocType(v: unknown): v is DocType {
  return (DOC_TYPES as readonly unknown[]).includes(v);
}
