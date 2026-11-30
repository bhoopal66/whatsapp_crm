/**
 * Guesses a customer document's type from its extracted text (a PDF text
 * layer or OCR output, English and/or Arabic) so the NAS copier can put the
 * type in the file's name.
 *
 * Precision comes first: a wrong type ends up on the company NAS under the
 * wrong name, while `null` only keeps today's name. So every type needs a
 * strong signal (a title, an issuer certificate heading or a machine-readable
 * zone), phrases that are also field labels on other documents never count
 * as strong on their own, and two types with strong signals give `null`
 * unless one clearly dominates.
 *
 * The NAS worker loads this file with plain Node type stripping, outside the
 * bundler: no imports, erasable TypeScript only, pure functions.
 */

export type DetectedDocType =
  | 'trade_licence'
  | 'emirates_id'
  | 'passport'
  | 'visa'
  | 'bank_statement'
  | 'vat_certificate'
  | 'corporate_tax_certificate'
  | 'moa'
  | 'poa'
  | 'ejari'
  | 'noc';

/** Same wording as the desk's `BUILTIN_DOC_LABELS` (a test holds them equal). */
export const DETECTED_DOC_LABELS: Readonly<Record<DetectedDocType, string>> = {
  trade_licence: 'Trade licence',
  emirates_id: 'Emirates ID',
  passport: 'Passport',
  visa: 'Residence visa',
  bank_statement: 'Bank statement',
  vat_certificate: 'VAT certificate',
  corporate_tax_certificate: 'Corporate tax certificate',
  moa: 'Memorandum of association',
  poa: 'Power of attorney',
  ejari: 'Ejari',
  noc: 'No objection certificate',
};

export interface DocTypeGuess {
  type: DetectedDocType;
  label: string;
  /** Rule points behind the guess; only meaningful relative to each other. */
  score: number;
}

/** A document's type shows on its first pages; this bounds the regex work. */
const MAX_CHARS = 30_000;

const STRONG = 10;
const MRZ = 15;
const COMBO = 10;
const FIELD = 2;
/** The leader's strong points must be this many times the runner-up's. */
const DOMINANCE = 3;
/**
 * For a `topOnly` rule, a title counts only this near the top of a page
 * (pdftotext separates pages with a form feed; OCR text is one page).
 */
const HEAD_CHARS = 400;

// ---------------------------------------------------------------- normalise

// Bidi marks and zero-width characters that pdftotext leaves inside words.
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Folds the text to one comparable form. Line breaks survive (as a single
 * `\n`) because a field label on the line after a title must not read as
 * that title's own field label, and the MRZ is matched line by line.
 */
function normalise(raw: string): string {
  return raw
    .slice(0, MAX_CHARS)
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[ـً-ْ]/g, '')
    .replace(/[آأإ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .toUpperCase()
    .replace(/\r\n?|[\f\v\u0085\u2028\u2029]/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim();
}

// ------------------------------------------------------------ Latin phrases

/** A space in a phrase may also be a line break, or lost by the OCR. */
function lat(src: string): string {
  return src.replace(/ (?!\?)/g, '[ \\n]?');
}

// OCR reads the I of LICENCE as l or 1 and drops letters' spacing.
const LIC = 'L ?[I1L!|] ?C ?E ?N ?[CS] ?E';
const PASSPORT = 'P ?A ?S ?S ?(?:E ?)?P ?[O0] ?R ?T';

// A word before a title that makes it a mention ("a copy of the trade
// licence", "6 months bank statement", "application for residence"), not
// the document's own heading.
const MENTION_BEFORE =
  "(?<!\\b(?:A|AN|THE|ANY|SUCH|THIS|THAT|ITS|HIS|HER|THEIR|YOUR|OUR|PER|OF|BY|FOR|COPY|COPIES|VALID|ATTESTED|SUBMIT|ATTACHED|LAST|LATEST|RECENT|MONTHS?|MONTH'S)[ \\n])";

// Words after a title, on the same line, that make it a field label
// ("Trade License No.", "Passport No:", "Residence visa expiry").
const FIELD_AFTER =
  '(?! ?[-/]? ?(?:N ?[O0°](?![A-Z])|NUMBER|NUM\\b|NBR|#|:|EXP|ISSU|VALID|COPY|COPIES|RENEW|CANCEL|FEES?\\b|DETAILS|HOLDER|SIZE|PHOTO|ATTEST|APPLICATION|FORM\\b|ADDRESS|REQUIRED|TYPE))';

/** A heading: strong only where it is not a field label or a mention. */
function title(src: string): RegExp {
  return new RegExp(`${MENTION_BEFORE}\\b${lat(src)}\\b${FIELD_AFTER}`);
}

/** A supporting phrase; `src` carries its own boundaries where it needs them. */
function phrase(src: string): RegExp {
  return new RegExp(lat(src));
}

function word(src: string): RegExp {
  return new RegExp(`\\b${lat(src)}\\b`);
}

// ----------------------------------------------------------- Arabic phrases

const AR = '\\u0620-\\u064A\\u066E-\\u06D3';
const AR_MENTION_BEFORE = [
  'صورة',
  'نسخة',
  'من',
  'بموجب',
  'حسب',
  'وفق',
  'وفقا',
  'مرفق',
  // An application, a form or a template for the document.
  'طلب',
  'استمارة',
  'نموذج',
];
const AR_FIELD_AFTER = ['رقم'];

/**
 * One regex for Arabic phrases, matched in logical order and in the orders
 * pdftotext produces for right-to-left runs: the whole phrase reversed
 * (visual order), letters reversed inside words, or words swapped. A whole
 * word only: a clitic (و, ب, ل) glued on marks running prose, not a heading.
 * With `heading`, the phrase also refuses a mention word before it and a
 * field label (رقم) after it on the same line, in each order. A one-word
 * phrase reads the same with its words swapped, so the swapped order's
 * alternative would accept what the logical order refused ("طلب إقامة"):
 * it refuses both on either side instead.
 */
function arabic(phrases: readonly string[], heading = false): RegExp {
  const alts = new Set<string>();
  for (const p of phrases) {
    const words = normalise(p).split(' ');
    for (const swapWords of [false, true]) {
      for (const flipLetters of [false, true]) {
        const flip = (w: string): string =>
          flipLetters ? Array.from(normalise(w)).reverse().join('') : w;
        const seq = (ws: readonly string[]): string => {
          const out = ws.map(flip);
          return (swapWords ? out.reverse() : out).join('[ \\n]?');
        };
        const tokens = (ws: readonly string[]): string =>
          ws.map((w) => flip(normalise(w))).join('|');
        const core = `(?<![${AR}])${seq(words)}(?![${AR}])`;
        if (!heading) {
          alts.add(core);
          continue;
        }
        const mention = tokens(AR_MENTION_BEFORE);
        const field = tokens(AR_FIELD_AFTER);
        const ahead = (t: string, sep: string): string =>
          `(?!${sep}(?:${t})(?![${AR}]))`;
        const behind = (t: string, sep: string): string =>
          `(?<!(?<![${AR}])(?:${t})${sep})`;
        if (words.length === 1) {
          alts.add(
            `${behind(mention, '[ \\n]')}${behind(field, ' ')}${core}${ahead(field, ' ')}${ahead(mention, ' ')}`
          );
          continue;
        }
        alts.add(
          swapWords
            ? `${behind(field, ' ')}${core}${ahead(mention, '[ \\n]')}`
            : `${behind(mention, '[ \\n]')}${core}${ahead(field, ' ')}`
        );
      }
    }
  }
  return new RegExp(`(?:${Array.from(alts).join('|')})`);
}

// ------------------------------------------------------------------- MRZ

const MRZ_ROW = /^[A-Z0-9<]{25,100}$/;
const FILLER_RUN = /<{5,}/;

/**
 * Types whose ICAO 9303 machine-readable zone is in the text. Rows are read
 * with spaces removed and `«`/`‹` taken as `<<`/`<`; a K next to a `<` is a
 * misread filler only when looking for the filler run, never in the header
 * (`P<KOR` is Korea).
 */
function mrzTypes(text: string): Set<DetectedDocType> {
  const rows = text
    .split('\n')
    .map((l) => l.replace(/\s+/g, '').replace(/«/g, '<<').replace(/‹/g, '<'));
  const hasFiller = (row: string): boolean =>
    MRZ_ROW.test(row) && FILLER_RUN.test(row.replace(/K(?=<)|(?<=<)K/g, '<'));
  const found = new Set<DetectedDocType>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!MRZ_ROW.test(row)) continue;
    // The filler run may sit on another row of the same zone: a UAE ID
    // card's first row is all digits.
    if (!rows.slice(Math.max(0, i - 2), i + 3).some(hasFiller)) continue;
    const digits = row.replace(/[^0-9]/g, '').length;
    // A passport's first row (44) holds only the state and the name; the
    // length keeps out an ID card's 30-character name row (PATEL<<...).
    if (/^P[A-Z<][A-Z][A-Z<]{2}/.test(row) && row.length >= 40) {
      if (digits <= 2) found.add('passport');
    } else if (/^I[A-Z<]ARE/.test(row) && digits >= 5) {
      found.add('emirates_id');
    } else if (/^V[A-Z<]ARE/.test(row) && row.length >= 34 && digits <= 2) {
      found.add('visa');
    }
  }
  return found;
}

// ------------------------------------------------------------------ rules

interface Combo {
  /** Any one of these, beside `need` of `with`; empty means `with` alone. */
  titles: readonly RegExp[];
  with: readonly RegExp[];
  need: number;
  /** And one of each of these groups, anywhere in the text. */
  every?: readonly (readonly RegExp[])[];
  /** Any of these and the combo does not count (the rest of the rule does). */
  unless?: readonly RegExp[];
}

interface Rule {
  type: DetectedDocType;
  strong: readonly RegExp[];
  combos: readonly Combo[];
  fields: readonly RegExp[];
  /** Any of these rules the type out (an entry permit is not a residence visa). */
  vetoes: readonly RegExp[];
  /**
   * Titles (strong and combo) count only at the top of a page; further down
   * they are a quote and only support. For a document others quote in their
   * body: the bilingual MOAs and POAs on file put their own heading anywhere
   * on the page, so a head limit for every type cost more than it fixed.
   */
  topOnly?: boolean;
  /** Fewer `fields` than this and the titles are a quote, not the document. */
  minFields?: number;
  /**
   * Any of these and, without the type's own MRZ, no title counts (strong
   * or combo): a form asking for the document quotes its title and fields.
   */
  forms?: readonly RegExp[];
}

const UAE = [
  word('UNITED ARAB EMIRATES'),
  arabic(['الإمارات العربية المتحدة']),
];

const TL_ISSUER = phrase(
  '\\b(?:DEPARTMENT OF ECONOM(?:Y AND TOURISM|IC DEVELOPMENT)|ECONOMIC DEVELOPMENT DEPARTMENT)\\b'
);
const TL_ISSUER_AR = arabic([
  'دائرة الاقتصاد والسياحة',
  'دائرة التنمية الاقتصادية',
]);
const TL_FREE_ZONE = word(
  '(?:DMCC|IFZA|RAKEZ|SHAMS|JAFZA|DAFZA|SAIF ZONE|MEYDAN FREE ZONE|AJMAN FREE ZONE|DUBAI SILICON OASIS|ADGM|KIZAD|HAMRIYAH FREE ZONE|FUJAIRAH CREATIVE CITY|SHARJAH PUBLISHING CITY|SPC FREE ZONE|UAQ FTZ|RAK ICC)'
);
const TL_NUMBER = phrase(`\\b${LIC} ?(?:N ?[O0°](?![A-Z])|NUMBER)`);
const TL_LEGAL = word('LEGAL (?:TYPE|FORM|STATUS)');
const TL_ACTIVITIES = word('(?:BUSINESS )?ACTIVIT(?:Y|IES)');
const TL_TYPE = phrase(`\\b${LIC} TYPE\\b`);

const PASSPORT_SURNAME = word('SURNAME');
const PASSPORT_GIVEN = word('GIVEN NAMES?');
const PASSPORT_CODE = word('(?:COUNTRY CODE|CODE OF ISSUING STATE)');
const PASSPORT_FIELDS = [
  word('NATIONALITY'),
  word('(?:DATE OF EXPIRY|EXPIRY DATE|DATE OF EXP)'),
  word('PLACE OF BIRTH'),
  word('DATE OF BIRTH'),
  word('DATE OF ISSUE'),
  PASSPORT_SURNAME,
  PASSPORT_GIVEN,
  word('AUTHORITY'),
  PASSPORT_CODE,
  arabic(['مكان الميلاد', 'تاريخ الانتهاء', 'الجنسية']),
];
// Without the MRZ, labels only a data page prints: forms, KYC sheets and
// shareholder tables ask for "Name" beside nationality and dates, never
// surname and given names with the issuing state's code or the type.
const PASSPORT_DATA_PAGE = [
  [PASSPORT_SURNAME],
  [PASSPORT_GIVEN],
  [
    PASSPORT_CODE,
    phrase('\\bTYPE(?: ?/ ?TYPE)?[\\s:]{0,3}P\\b'),
    phrase(`\\b${PASSPORT} ?(?:N ?[O0°](?![A-Z])|NUMBER)`),
  ],
];

// PASSPORT as a column of a table header ("Name Nationality Passport Date
// of Birth") sits between other field labels on its line.
const PASSPORT_TITLE = new RegExp(
  `(?<!\\b(?:NAME|NATIONALITY|SURNAME|GENDER|SEX) )${title(PASSPORT).source}(?! (?:NATIONALITY|DATE|DOB|NAME|SURNAME|BIRTH|PLACE|EXPIRY|ISSUE)\\b)`
);
// A form asks for passport details; a passport's data page never names
// itself an application or form. Not SIGNATURE: data pages print one.
const FORM_WORDS = [
  word('APPLICATION'),
  word('FORM'),
  word('KYC'),
  word('KNOW YOUR CUSTOMER'),
];

// An application for, or the cancellation of, a visa quotes its title and
// its fields; a visa page never prints these.
const VISA_FORM_WORDS = [
  word('APPLICATION'),
  word('FORM'),
  word('CANCELL?ATION'),
  arabic(['طلب', 'استمارة', 'نموذج', 'إلغاء']),
];

const VISA_FIELDS = [
  phrase('\\bU ?\\.? ?I ?\\.? ?D\\b'),
  word('FILE (?:N[O0°]|NUMBER)'),
  word('SPONSOR'),
  word('PROFESSION'),
  word('ACCOMPANIED BY'),
  word('PLACE OF ISSUE'),
  arabic(['رقم الملف', 'الرقم الموحد']),
  arabic(['الكفيل']),
  arabic(['المهنة']),
];

// Opening/closing/available balances, value date, IBAN: three together
// make a statement without its title only beside a transaction table
// (debit and credit columns, dated rows). IBAN alone is an invoice; IBAN,
// available balance and value date alone are a balance letter.
// The debit and credit columns head one line (or, extracted one cell per
// line, two bare lines): a letter names a debit card, a direct debit or a
// fixed deposit on lines of their own.
const DEBIT = '(?:DEBITS?|WITHDRAWALS?)(?! ?CARDS?\\b)';
const CREDIT = '(?:CREDITS?|DEPOSITS?)(?! ?CARDS?\\b)';
const AR_DEBIT = arabic(['مدين']).source;
const AR_CREDIT = arabic(['دائن']).source;
const STATEMENT_TABLE = [
  [
    new RegExp(`\\b${DEBIT}\\b[^\\n]*\\b${CREDIT}\\b`),
    new RegExp(`\\b${CREDIT}\\b[^\\n]*\\b${DEBIT}\\b`),
    new RegExp(`(?:^|\\n)${DEBIT}\\n${CREDIT}(?:\\n|$)`),
    new RegExp(`(?:^|\\n)${CREDIT}\\n${DEBIT}(?:\\n|$)`),
    new RegExp(`${AR_DEBIT}[^\\n]*${AR_CREDIT}|${AR_CREDIT}[^\\n]*${AR_DEBIT}`),
  ],
  // Four dates (01/02/2024, 01-FEB-24, 2024-02-01); anchored so a text
  // with fewer is rejected in one pass.
  [
    /^(?:[\s\S]*?\b(?:\d{1,2}[-/. ](?:\d{1,2}|[A-Z]{3,9})[-/. ]\d{2,4}|\d{4}-\d{2}-\d{2})\b){4}/,
  ],
];
const STATEMENT_FIELDS = [
  word('OPENING BALANCE'),
  word('CLOSING BALANCE'),
  word('BALANCE (?:BROUGHT FORWARD|B ?/ ?F)'),
  word('VALUE DATE'),
  word('IBAN'),
  word('AVAILABLE BALANCE'),
  arabic(['الرصيد الافتتاحي']),
  arabic(['الرصيد الختامي']),
  arabic(['الرصيد المتاح']),
];

// The Federal Tax Authority heads VAT and corporate tax certificates alike;
// the tax named in the body decides which one it is.
const FTA_TITLES = [
  title('TAX REGISTRATION CERTIFICATE'),
  arabic(['شهادة التسجيل الضريبي', 'شهادة تسجيل ضريبي'], true),
];
const FTA_ISSUER = [
  word('FEDERAL TAX AUTHORITY'),
  arabic(['الهيئة الاتحادية للضرائب']),
];
// The real certificates seldom print TAX REGISTRATION CERTIFICATE as one
// run or TRN as a word: the issuer and the registration identify them.
const FTA_REGISTRATION = [
  word('TAX REGISTRATION'),
  arabic(['التسجيل الضريبي', 'تسجيل ضريبي']),
];
// Returns carry the TRN too; the certificates on file all say certificate
// (and print "first VAT return period", so RETURN alone is no veto). That
// label wraps to "First" / "VAT Return" / "Period": a RETURN line after
// FIRST or before PERIOD or DUE is the label, not a return's heading.
const FTA_CERTIFICATE = [word('CERTIFICATE'), arabic(['شهادة'])];
const FTA_RETURN = [
  phrase('\\b(?:VAT|CT) ?201\\b'),
  /(?:^|\n)(?<!\bFIRST\n)(?:VAT|(?:CORPORATE )?TAX) ?RETURN(?!\n(?:PERIOD|DUE)\b)(?:\n|$)/,
];
const FTA_FIELDS = [
  ...FTA_ISSUER,
  word('(?:TRN|TAX REGISTRATION NUMBER)'),
  word('EFFECTIVE (?:REGISTRATION )?DATE'),
  arabic(['رقم التسجيل الضريبي']),
];

const EJARI_FIELDS = [
  word('(?:LESSOR|LANDLORD)'),
  word('(?:LESSEE|TENANT)'),
  word('(?:ANNUAL RENT|RENT AMOUNT)'),
  word('CONTRACT PERIOD'),
  word('SECURITY DEPOSIT'),
  word('(?:PLOT|PREMISES) N[O0]'),
  arabic(['المؤجر']),
  arabic(['المستأجر']),
  arabic(['قيمة الإيجار']),
];

const RULES: readonly Rule[] = [
  {
    type: 'trade_licence',
    strong: [
      title(`(?:TRADE|COMMERCIAL|PROFESSIONAL|INDUSTRIAL) ${LIC}`),
      arabic(['رخصة تجارية', 'رخصة مهنية', 'رخصة صناعية'], true),
    ],
    // Free-zone licences are often headed just LICENCE.
    combos: [
      {
        titles: [title(LIC)],
        with: [
          TL_ISSUER,
          TL_ISSUER_AR,
          TL_FREE_ZONE,
          TL_NUMBER,
          TL_LEGAL,
          TL_ACTIVITIES,
          TL_TYPE,
        ],
        need: 3,
      },
    ],
    fields: [
      TL_ISSUER,
      TL_ISSUER_AR,
      TL_FREE_ZONE,
      TL_NUMBER,
      arabic(['رقم الرخصة']),
      TL_LEGAL,
      arabic(['الشكل القانوني']),
      TL_ACTIVITIES,
      arabic(['الأنشطة', 'النشاط']),
      TL_TYPE,
      word('COMMERCIAL REGIST(?:ER|RY|RATION)'),
      word('TRADE NAME'),
      arabic(['الاسم التجاري']),
    ],
    // MOAs, POAs, tenancy contracts and tax certificates name the licence,
    // and a wrapped "Licence No." label reads as a heading. A real licence
    // prints its details (every one on file showed five or more).
    topOnly: true,
    minFields: 3,
    // A tax certificate quotes the licence; the FTA never issues one.
    vetoes: FTA_ISSUER,
  },
  {
    type: 'emirates_id',
    strong: [
      title('RESIDENT IDENTITY CARD'),
      arabic(['بطاقة هوية مقيم'], true),
    ],
    combos: [
      {
        titles: [
          title('IDENTITY CARD'),
          arabic(['بطاقة هوية', 'بطاقة الهوية'], true),
        ],
        with: UAE,
        need: 1,
      },
    ],
    // The ID number is printed on visas and forms too: supporting only.
    fields: [
      phrase('\\b784[- ]?(?:19|20)\\d{2}[- ]?\\d{7}[- ]?\\d\\b'),
      word('ID (?:NUMBER|N[O0])'),
      word('(?:FEDERAL AUTHORITY FOR IDENTITY|EMIRATES IDENTITY AUTHORITY)'),
      word('CARD NUMBER'),
      arabic(['الهيئة الاتحادية للهوية', 'رقم الهوية']),
    ],
    vetoes: [],
  },
  {
    type: 'passport',
    // Beside the MRZ, only the PASSPORT heading with passport fields:
    // "Passport No." is a field on visas and in licence partner lists.
    strong: [],
    combos: [
      {
        titles: [PASSPORT_TITLE, arabic(['جواز سفر'], true)],
        with: PASSPORT_FIELDS,
        need: 3,
        every: PASSPORT_DATA_PAGE,
        unless: FORM_WORDS,
      },
    ],
    fields: PASSPORT_FIELDS,
    vetoes: [],
    // A form's Passport section sits further down; the MRZ counts anywhere.
    topOnly: true,
  },
  {
    type: 'visa',
    strong: [
      title('RESIDENCE VISA'),
      title('RESIDENCE PERMIT'),
      arabic(['تأشيرة إقامة', 'إذن إقامة', 'تصريح إقامة'], true),
    ],
    // A bare RESIDENCE / إقامة heading is also "place of residence". Not
    // the RESIDENCE of a RESIDENCE VISA the field check refused.
    combos: [
      {
        titles: [
          new RegExp(
            `${title('RESIDENCE').source}(?![ \\n]?(?:VISA|PERMIT)\\b)`
          ),
          arabic(['إقامة'], true),
        ],
        with: VISA_FIELDS,
        need: 2,
      },
    ],
    fields: VISA_FIELDS,
    forms: VISA_FORM_WORDS,
    vetoes: [
      title('ENTRY PERMIT'),
      title('(?:VISIT|TOURIST) VISA'),
      arabic(['إذن دخول'], true),
    ],
    // Forms quote RESIDENCE in their body; the MRZ counts anywhere.
    topOnly: true,
  },
  {
    type: 'bank_statement',
    strong: [
      title('STATEMENT OF ACCOUNTS?'),
      title('(?:ACCOUNT|BANK) STATEMENT'),
      arabic(['كشف حساب'], true),
    ],
    combos: [
      { titles: [], with: STATEMENT_FIELDS, need: 3, every: STATEMENT_TABLE },
    ],
    fields: [
      ...STATEMENT_FIELDS,
      word('ACCOUNT (?:NUMBER|N[O0])'),
      word('(?:STATEMENT PERIOD|PERIOD FROM)'),
      word('(?:TRANSACTION|POSTING) DATE'),
      arabic(['رقم الحساب']),
    ],
    vetoes: [],
  },
  {
    type: 'vat_certificate',
    strong: [
      title('(?:VAT|VALUE ADDED TAX) REGISTRATION CERTIFICATE'),
      arabic(['شهادة تسجيل ضريبة القيمة المضافة'], true),
    ],
    combos: [
      {
        titles: FTA_TITLES,
        with: [
          word('(?:VALUE ADDED TAX|VAT)'),
          arabic(['ضريبة القيمة المضافة']),
        ],
        need: 1,
      },
      {
        titles: [],
        with: [
          word('(?:VALUE ADDED TAX|VAT)'),
          arabic(['ضريبة القيمة المضافة']),
        ],
        need: 1,
        every: [FTA_ISSUER, FTA_REGISTRATION, FTA_CERTIFICATE],
      },
    ],
    fields: FTA_FIELDS,
    vetoes: FTA_RETURN,
  },
  {
    type: 'corporate_tax_certificate',
    strong: [
      title('CORPORATE TAX REGISTRATION CERTIFICATE'),
      arabic(['شهادة تسجيل ضريبة الشركات'], true),
    ],
    combos: [
      {
        titles: FTA_TITLES,
        with: [word('CORPORATE TAX'), arabic(['ضريبة الشركات'])],
        need: 1,
      },
      {
        titles: [],
        with: [word('CORPORATE TAX'), arabic(['ضريبة الشركات'])],
        need: 1,
        every: [FTA_ISSUER, FTA_REGISTRATION, FTA_CERTIFICATE],
      },
    ],
    fields: FTA_FIELDS,
    vetoes: FTA_RETURN,
  },
  {
    type: 'moa',
    strong: [
      title('MEMORANDUM OF ASSOCIATION'),
      title('ARTICLES OF ASSOCIATION'),
      arabic(['عقد تأسيس', 'عقد التأسيس'], true),
      arabic(['النظام الأساسي'], true),
    ],
    combos: [],
    fields: [
      word('SHARE CAPITAL'),
      word('PARTNERS?'),
      word('SHAREHOLDERS?'),
      word('LIMITED LIABILITY COMPANY'),
      arabic(['رأس المال']),
      arabic(['الشركاء']),
    ],
    vetoes: [],
  },
  {
    type: 'poa',
    // وكالة alone is also an agency (a travel agency): only the deed names.
    strong: [
      title('POWER OF ATTORNEY'),
      arabic(['وكالة عامة', 'وكالة خاصة', 'سند وكالة'], true),
    ],
    combos: [],
    fields: [
      word('PRINCIPAL'),
      word('ATTORNEY[- ]?IN[- ]?FACT'),
      word('HEREBY (?:APPOINT|AUTHORI[SZ]E)'),
      word('NOTARY(?: PUBLIC)?'),
      word('ON (?:MY|OUR|HIS|HER|ITS) BEHALF'),
      arabic(['الموكل']),
      arabic(['الوكيل']),
      arabic(['الكاتب العدل']),
    ],
    vetoes: [],
  },
  {
    type: 'ejari',
    // A bare EJARI also shows up as a bank-statement payment line.
    strong: [
      title('TENANCY (?:CONTRACT|AGREEMENT)'),
      title('LEASE AGREEMENT'),
      title('EJARI CERTIFICATE'),
      title('TAWTHEEQ'),
      arabic(['عقد إيجار', 'عقد الإيجار'], true),
    ],
    combos: [{ titles: [title('EJARI')], with: EJARI_FIELDS, need: 2 }],
    fields: [word('EJARI'), ...EJARI_FIELDS],
    // A utility bill names the tenant and the Ejari it was opened against;
    // only a bill reads a meter.
    vetoes: [word('(?:KWH|METER READINGS?)')],
  },
  {
    type: 'noc',
    // "No objection" in passing is not a certificate.
    strong: [
      title('NO OBJECTION (?:CERTIFICATE|LETTER)'),
      arabic(['شهادة عدم ممانعة', 'عدم ممانعة'], true),
    ],
    combos: [],
    fields: [
      word('NOC'),
      word('TO WHOM IT MAY CONCERN'),
      word('NO OBJECTION'),
      arabic(['لا مانع']),
      arabic(['إلى من يهمه الأمر']),
    ],
    vetoes: [],
  },
];

// ----------------------------------------------------------------- detect

function countHits(res: readonly RegExp[], text: string): number {
  let n = 0;
  for (const re of res) if (re.test(text)) n++;
  return n;
}

interface Scored {
  type: DetectedDocType;
  /** Points from strong signals only: what qualifies and what dominates. */
  strength: number;
  score: number;
}

/**
 * The top of every page, joined: where a `topOnly` document's own title
 * sits. A bundle's second document starts a page, so its title competes.
 */
function pageHeads(raw: string): string {
  return raw
    .slice(0, MAX_CHARS)
    .split('\f')
    .map((page) => {
      const norm = normalise(page);
      // To the end of a line, so a cut never turns "TRADE LICENCE NO."
      // into a heading.
      const end = norm.indexOf('\n', HEAD_CHARS);
      return end < 0 ? norm : norm.slice(0, end);
    })
    .join('\n');
}

function scoreRule(
  rule: Rule,
  text: string,
  heads: string,
  mrz: Set<DetectedDocType>
): Scored | null {
  if (rule.vetoes.some((re) => re.test(text))) return null;
  const titles = rule.topOnly ? heads : text;
  const formed =
    !mrz.has(rule.type) && (rule.forms ?? []).some((re) => re.test(text));
  const headed = formed ? 0 : countHits(rule.strong, titles);
  let strength = STRONG * headed;
  if (mrz.has(rule.type)) strength += MRZ;
  for (const combo of formed ? [] : rule.combos) {
    const titled =
      combo.titles.length === 0 || combo.titles.some((re) => re.test(titles));
    const every = (combo.every ?? []).every((group) =>
      group.some((re) => re.test(text))
    );
    const vetoed = (combo.unless ?? []).some((re) => re.test(text));
    if (
      titled &&
      every &&
      !vetoed &&
      countHits(combo.with, text) >= combo.need
    ) {
      strength += COMBO;
    }
  }
  if (strength === 0) return null;
  const fields = countHits(rule.fields, text);
  if (fields < (rule.minFields ?? 0)) return null;
  // A title quoted further down supports, like a field.
  const quoted = Math.max(0, countHits(rule.strong, text) - headed);
  return {
    type: rule.type,
    strength,
    score: strength + FIELD * (fields + quoted),
  };
}

/**
 * The document's type, or null when the text gives no strong signal or two
 * types compete (a bundle such as "KYC docs.pdf" holding a passport, an
 * Emirates ID and a licence).
 */
export function detectDocType(text: string): DocTypeGuess | null {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const norm = normalise(text);
  const heads = pageHeads(text);
  const mrz = mrzTypes(norm);
  const ranked: Scored[] = [];
  for (const rule of RULES) {
    const s = scoreRule(rule, norm, heads, mrz);
    if (s) ranked.push(s);
  }
  if (ranked.length === 0) return null;
  // Stable sort: ties keep RULES order, so the answer is deterministic.
  ranked.sort((a, b) => b.strength - a.strength || b.score - a.score);
  const [lead, next] = ranked;
  if (next && lead.strength < DOMINANCE * next.strength) return null;
  return {
    type: lead.type,
    label: DETECTED_DOC_LABELS[lead.type],
    score: lead.score,
  };
}
