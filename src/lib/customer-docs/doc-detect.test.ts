import { describe, expect, it } from 'vitest';

import { BUILTIN_DOC_LABELS } from '@/lib/desk/doc-types';

import { DETECTED_DOC_LABELS, detectDocType } from './doc-detect';

// Every text here is synthetic: invented names, numbers and companies.

const typeOf = (text: string) => detectDocType(text)?.type ?? null;
const lines = (...l: string[]) => l.join('\n');
/** pdftotext's visual order: each line's characters reversed. */
const visual = (text: string) =>
  text
    .split('\n')
    .map((l) => Array.from(l).reverse().join(''))
    .join('\n');

const ICAO_TD3 = lines(
  'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
  'L898902C36UTO7408122F1204159ZE184226B<<<<<10'
);

const UAE_TD1 = lines(
  'ILARE1234567890784199012345678',
  '9001011M3001019ARE<<<<<<<<<<<6',
  'SAMPLE<<PERSON<<<<<<<<<<<<<<<<'
);

const TRADE_LICENCE = lines(
  'GOVERNMENT OF DUBAI',
  'Department of Economy and Tourism',
  'COMMERCIAL LICENSE',
  'License No. 123456',
  'Trade Name: SAMPLE GENERAL TRADING L.L.C',
  'Legal Type: Limited Liability Company (LLC)',
  'Issue Date 01/02/2024   Expiry Date 31/01/2025',
  'Activities: General Trading',
  'License Members',
  'No.  Name           Nationality  Role     Passport No.',
  '1    JOHN SAMPLE    Utopia       Manager  Z1234567'
);

const EMIRATES_ID = lines(
  'UNITED ARAB EMIRATES',
  'FEDERAL AUTHORITY FOR IDENTITY, CITIZENSHIP, CUSTOMS & PORT SECURITY',
  'Resident Identity Card',
  'ID Number 784-1990-1234567-1',
  'Name: John Sample',
  'Date of Birth 01/01/1990   Nationality Utopia'
);

const VISA = lines(
  'UNITED ARAB EMIRATES',
  'RESIDENCE VISA',
  'ID No 784-1990-1234567-1',
  'U.I.D No 123456789',
  'File No 201/2023/1234567',
  'Passport No Z1234567',
  'Full Name JOHN SAMPLE',
  'Profession MANAGER',
  'Sponsor SAMPLE TRADING LLC',
  'Place of Issue DUBAI',
  'Issue Date 01/01/2024   Expiry Date 31/12/2025'
);

const BANK_STATEMENT = lines(
  'SAMPLE BANK PJSC',
  'STATEMENT OF ACCOUNT',
  'Account Number 1234567890',
  'IBAN AE070331234567890123456',
  'Statement Period 01/01/2024 to 31/01/2024',
  'Opening Balance 10,000.00',
  'Date  Value Date  Description  Debit  Credit  Balance',
  '02/01 02/01 EJARI REGISTRATION FEE 220.00 9,780.00',
  'Closing Balance 12,000.00'
);

const TENANCY = lines(
  'Government of Dubai - Land Department',
  'TENANCY CONTRACT',
  'Owner / Lessor Name: SAMPLE PROPERTIES LLC',
  'Tenant Name: SAMPLE TRADING LLC   Trade License No. 123456',
  "Tenant's Emirates ID No. 784-1990-1234567-1   Passport No. Z1234567",
  'Annual Rent AED 60,000   Security Deposit AED 5,000',
  'Contract Period From 01/01/2024 To 31/12/2024',
  'The landlord has no objection to the tenant registering with Ejari.'
);

const VAT_CERTIFICATE = lines(
  'Federal Tax Authority',
  'Tax Registration Certificate',
  'This is to certify that the person below is registered for Value Added Tax',
  'Legal Name: SAMPLE TRADING LLC',
  'Trade License No. 123456',
  'TRN 100123456700003',
  'Effective Registration Date 01/01/2018'
);

const MOA = lines(
  'MEMORANDUM OF ASSOCIATION',
  'of SAMPLE TRADING L.L.C',
  'registered under Trade License No. 123456 issued by the Department of',
  'Economy and Tourism, a limited liability company with share capital',
  'of AED 300,000 held by the partners below.',
  'The manager may grant a power of attorney to any person.'
);

const POA = lines(
  'POWER OF ATTORNEY',
  'I, JOHN SAMPLE, holder of Passport No. Z1234567 and Emirates ID No.',
  '784-1990-1234567-1, hereby appoint MARY SAMPLE as my attorney-in-fact',
  'to act on my behalf before all government departments.',
  'Notary Public'
);

const NOC = lines(
  'NO OBJECTION CERTIFICATE',
  'To whom it may concern',
  'SAMPLE TRADING LLC has no objection to Mr JOHN SAMPLE opening a bank',
  'account in his own name.'
);

describe('detectDocType: English positives', () => {
  it.each([
    ['trade_licence', TRADE_LICENCE],
    ['emirates_id', EMIRATES_ID],
    ['visa', VISA],
    ['bank_statement', BANK_STATEMENT],
    ['ejari', TENANCY],
    ['vat_certificate', VAT_CERTIFICATE],
    ['moa', MOA],
    ['poa', POA],
    ['noc', NOC],
  ])('%s', (type, text) => {
    expect(typeOf(text)).toBe(type);
  });

  it('passport: the PASSPORT heading beside passport fields', () => {
    const text = lines(
      'REPUBLIC OF UTOPIA',
      'PASSPORT',
      'Type P   Country Code UTO   Passport No. L898902C3',
      'Surname ERIKSSON',
      'Given Names ANNA MARIA',
      'Nationality UTOPIAN',
      'Date of Birth 12 AUG 1974   Place of Birth ZENITH',
      'Date of Expiry 15 APR 2012'
    );
    expect(typeOf(text)).toBe('passport');
  });

  it('VAT certificate by its own heading', () => {
    expect(
      typeOf(lines('VAT Registration Certificate', 'TRN 100123456700003'))
    ).toBe('vat_certificate');
  });

  it('corporate tax: a Tax Registration Certificate for Corporate Tax', () => {
    const text = lines(
      'Federal Tax Authority',
      'Tax Registration Certificate',
      'This is to certify that the person below is registered for Corporate Tax',
      'Legal Name: SAMPLE TRADING LLC',
      'Trade License No. 123456',
      'TRN 100123456700003'
    );
    expect(typeOf(text)).toBe('corporate_tax_certificate');
  });

  it('Ejari certificate: EJARI beside tenancy fields', () => {
    const text = lines(
      'EJARI',
      'Lessor: SAMPLE PROPERTIES LLC',
      'Lessee: JOHN SAMPLE',
      'Annual Rent AED 45,000'
    );
    expect(typeOf(text)).toBe('ejari');
  });

  it('bank statement without a title: statement fields beside a transaction table', () => {
    const text = lines(
      'SAMPLE BANK PJSC',
      'IBAN AE070331234567890123456',
      'Opening Balance 10,000.00',
      'Date Description Debit Credit Balance',
      '02/01/2024 SALARY 5,000.00 15,000.00',
      '05/01/2024 RENT 3,000.00 12,000.00',
      '09/01/2024 TRANSFER 1,000.00 11,000.00',
      '15/01/2024 REFUND 1,000.00 12,000.00',
      'Closing Balance 12,000.00'
    );
    expect(typeOf(text)).toBe('bank_statement');
  });

  it('a free-zone licence headed just LICENCE, with licence fields', () => {
    const text = lines(
      'IFZA',
      'LICENCE',
      'Licence No. 12345',
      'Legal Form: FZCO',
      'Activities: Management consultancy'
    );
    expect(typeOf(text)).toBe('trade_licence');
  });

  it('returns the label and a positive score', () => {
    expect(detectDocType(EMIRATES_ID)).toEqual({
      type: 'emirates_id',
      label: 'Emirates ID',
      score: expect.any(Number),
    });
    expect(detectDocType(EMIRATES_ID)!.score).toBeGreaterThan(0);
  });
});

describe('detectDocType: Arabic', () => {
  it('trade licence, with tatweel, harakat and Arabic-Indic digits', () => {
    const text = lines(
      'حكومة دبي',
      'دائرة الاقتصاد والسياحة',
      'رُخْصَة تـجـارية',
      'رقم الرخصة ١٢٣٤٥٦',
      'الشكل القانوني: شركة ذات مسؤولية محدودة',
      'الأنشطة: تجارة عامة'
    );
    expect(typeOf(text)).toBe('trade_licence');
  });

  it('bank statement', () => {
    const text = lines(
      'بنك تجريبي',
      'كشف حساب',
      'رقم الحساب ۱۲۳۴۵۶۷۸۹۰',
      'الرصيد الافتتاحي ١٠٠٠٠',
      'الرصيد الختامي ١٢٠٠٠'
    );
    expect(typeOf(text)).toBe('bank_statement');
  });

  it('bank statement title in Arabic presentation forms (NFKC)', () => {
    const presentation = 'ﻙﺵﻑ ﺡﺱﺍﺏ';
    expect(typeOf(lines('SAMPLE BANK', presentation, 'IBAN AE07'))).toBe(
      'bank_statement'
    );
  });

  it('Ejari', () => {
    const text = lines(
      'عقد إيجار',
      'المؤجر: شركة العقارات التجريبية',
      'المستأجر: جون سامبل',
      'قيمة الإيجار السنوية ٦٠٠٠٠ درهم'
    );
    expect(typeOf(text)).toBe('ejari');
  });

  it('Emirates ID', () => {
    const text = lines(
      'دولة الإمارات العربية المتحدة',
      'بطاقة هوية مقيم',
      'رقم الهوية ٧٨٤-١٩٩٠-١٢٣٤٥٦٧-١',
      'الاسم: جون سامبل'
    );
    expect(typeOf(text)).toBe('emirates_id');
  });

  it('power of attorney (وكالة عامة)', () => {
    expect(typeOf(lines('وكالة عامة', 'الموكل: جون سامبل'))).toBe('poa');
  });

  it('a trade licence in visual order (pdftotext reversed the lines)', () => {
    const text = visual(
      lines(
        'رخصة تجارية',
        'دائرة الاقتصاد والسياحة',
        'رقم الرخصة 123456',
        'الشكل القانوني ذات مسؤولية محدودة'
      )
    );
    expect(text).not.toContain('رخصة');
    expect(typeOf(text)).toBe('trade_licence');
  });

  it('an Ejari contract with letters reversed inside each word', () => {
    const flipWords = (l: string) =>
      l
        .split(' ')
        .map((w) => Array.from(w).reverse().join(''))
        .join(' ');
    const text = ['عقد إيجار', 'المؤجر: شركة', 'المستأجر: جون']
      .map(flipWords)
      .join('\n');
    expect(typeOf(text)).toBe('ejari');
  });

  it('a field label on the line after an Arabic title leaves it a title', () => {
    expect(typeOf(lines('كشف حساب', 'رقم الحساب 123'))).toBe('bank_statement');
  });

  it('an Arabic title followed by رقم on the same line is a field label', () => {
    expect(typeOf('يحمل رخصة تجارية رقم 123456')).toBeNull();
  });
});

describe('detectDocType: machine-readable zones', () => {
  it('the ICAO 9303 specimen passport MRZ alone is a passport', () => {
    expect(typeOf(ICAO_TD3)).toBe('passport');
  });

  it('a UAE ID card MRZ (ILARE...) is an Emirates ID', () => {
    expect(typeOf(UAE_TD1)).toBe('emirates_id');
  });

  it('a UAE visa MRZ (V<ARE...) is a residence visa', () => {
    const text = lines(
      'V<ARESAMPLE<<JOHN<<<<<<<<<<<<<<<<<<<<<<<<<<<',
      'Z1234567<8UTO9001011M2512315<<<<<<<<<<<<<<<<'
    );
    expect(typeOf(text)).toBe('visa');
  });

  it('OCR noise: spaces, « and ‹ inside the passport MRZ', () => {
    const text = lines(
      'P<UTO ERIKSSON«ANNA‹MARIA «««««««« <<<',
      'L898902C3 6UTO7408122F1204159ZE184226B««<10'
    );
    expect(typeOf(text)).toBe('passport');
  });

  it('OCR noise: K read for < in an ID card MRZ', () => {
    // No run of five < exists until the K next to a < is read as one.
    const text = lines(
      'ILARE 123456789 0784199012345678',
      '9001011M3001019ARE<<K<<K<<<K<6',
      'SAMPLE<<PERSONK<<K<<<K<<K<<<K<'
    );
    expect(typeOf(text)).toBe('emirates_id');
  });

  it("an ID card's name row starting with P is not a passport", () => {
    const text = lines(
      'ILARE1234567890784199012345678',
      '9001011M3001019ARE<<<<<<<<<<<6',
      'PATEL<<RAJ<<<<<<<<<<<<<<<<<<<<'
    );
    expect(typeOf(text)).toBe('emirates_id');
  });

  it('a passport MRZ of another state (P<KOR) keeps its K', () => {
    expect(
      typeOf(
        lines(
          'P<KORSAMPLE<<JOHN<<<<<<<<<<<<<<<<<<<<<<<<<<<',
          'M12345678<0KOR9001011M3001019<<<<<<<<<<<<<<0'
        )
      )
    ).toBe('passport');
  });
});

describe('detectDocType: field labels that are not titles', () => {
  it('"Trade License No." in a tenancy contract: Ejari', () => {
    expect(typeOf(TENANCY)).toBe('ejari');
  });

  it('"Trade License No." on a VAT certificate: VAT certificate', () => {
    expect(typeOf(VAT_CERTIFICATE)).toBe('vat_certificate');
  });

  it('"Trade License No." in an MOA: MOA', () => {
    expect(typeOf(MOA)).toBe('moa');
  });

  it('"Trade License No." in a bank letter: null', () => {
    const text = lines(
      'To whom it may concern',
      'We confirm that SAMPLE TRADING LLC, Trade License No. 123456,',
      'maintains a current account with us.',
      'Account No 1234567890   IBAN AE070331234567890123456'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('"Passport No." on a residence visa: visa, not passport', () => {
    expect(typeOf(VISA)).toBe('visa');
  });

  it('"Passport No." in a licence partner list: trade licence', () => {
    expect(TRADE_LICENCE).toContain('Passport No.');
    expect(typeOf(TRADE_LICENCE)).toBe('trade_licence');
  });

  it('a PASSPORT heading without passport fields: null', () => {
    expect(detectDocType(lines('PASSPORT', 'Name: John Sample'))).toBeNull();
  });

  it('an Emirates ID number on a form: null', () => {
    const text = lines(
      'Customer onboarding form',
      'Name: John Sample',
      'Emirates ID No: 784-1990-1234567-1',
      'Country: United Arab Emirates'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('an invoice with an IBAN: null', () => {
    const text = lines(
      'TAX INVOICE',
      'SAMPLE TRADING LLC   TRN 100123456700003',
      'Invoice No INV-001',
      'Consulting services    1    1,000.00',
      'VAT 5%    50.00',
      'Total AED 1,050.00',
      'Account Name SAMPLE TRADING LLC',
      'IBAN AE070331234567890123456'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a VAT certificate mentioning only VAT is not corporate tax', () => {
    expect(typeOf(VAT_CERTIFICATE)).not.toBe('corporate_tax_certificate');
  });

  it('وكالة alone (a travel agency) is not a power of attorney', () => {
    const text = lines(
      'وكالة النجوم للسفر والسياحة',
      'فاتورة تذكرة طيران دبي - القاهرة',
      'المبلغ ١٢٠٠ درهم'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('"no objection" in passing is not a NOC', () => {
    const text = lines(
      'Dear Sir,',
      'The landlord has no objection to the renovation works.',
      'Regards'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('an entry permit is not a residence visa', () => {
    const text = lines(
      'UNITED ARAB EMIRATES',
      'ENTRY PERMIT',
      'Purpose: work and residence',
      'UID No 123456789',
      'Full Name JOHN SAMPLE   Passport No Z1234567',
      'Profession MANAGER   Sponsor SAMPLE TRADING LLC',
      'Place of Issue DUBAI'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a checklist naming documents ("copy of the trade licence"): null', () => {
    const text = lines(
      'Please submit:',
      'a copy of the trade license',
      '6 months bank statement',
      'a valid residence visa'
    );
    expect(detectDocType(text)).toBeNull();
  });
});

describe('detectDocType: look-alike forms, returns and letters', () => {
  it('an FTA VAT return (TRN, tax period) is not a VAT certificate', () => {
    const text = lines(
      'Federal Tax Authority',
      'VAT Return',
      'VAT201',
      'Tax Registration Number (TRN) 100123456700003',
      'Legal Name of Entity SAMPLE TRADING LLC',
      'Tax Period 01/01/2024 - 31/03/2024',
      'Standard rated supplies AED 100,000.00   VAT amount AED 5,000.00'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('an FTA corporate tax return is not a corporate tax certificate', () => {
    const text = lines(
      'Federal Tax Authority',
      'Corporate Tax Return',
      'Tax Registration Number (TRN) 100123456700003',
      'Legal Name of Entity SAMPLE TRADING LLC',
      'Tax Period 01/01/2024 - 31/12/2024',
      'Taxable income AED 500,000.00   Corporate Tax payable AED 18,000.00'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a customer information sheet with a Passport section lower down: null', () => {
    const text = lines(
      'SAMPLE BANK PJSC',
      'CUSTOMER INFORMATION',
      'Full Name JOHN SAMPLE',
      'Nationality UTOPIAN',
      'Date of Birth 01/01/1990   Place of Birth ZENITH',
      'Residential Address Villa 12, Street 34, Sample Community, Dubai',
      'Mobile +971 50 123 4567   Email john.sample@example.com',
      'Employer SAMPLE TRADING LLC   Designation Manager',
      'Monthly income AED 30,000   Source of funds Salary',
      'Purpose of account Personal savings and salary credits',
      'Account type Current   Currency AED   Branch Sample Branch',
      'Passport',
      'Number Z1234567',
      'Date of Issue 01/01/2020',
      'Date of Expiry 31/12/2029'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a shareholder table header (Name Nationality Passport ...): null', () => {
    const text = lines(
      'Shareholders',
      'Name Nationality Passport Date of Birth Date of Expiry',
      'JOHN SAMPLE UTOPIAN Z1234567 01/01/1990 31/12/2029',
      'MARY SAMPLE UTOPIAN Z7654321 02/02/1991 30/11/2030'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a passport renewal application form: null', () => {
    const text = lines(
      'EMBASSY OF UTOPIA',
      'PASSPORT SERVICES',
      'Application for renewal',
      'Surname SAMPLE   Given Names JOHN',
      'Nationality UTOPIAN',
      'Date of Birth 01/01/1990   Place of Birth ZENITH',
      'Current passport: Date of Issue 01/01/2015   Date of Expiry 31/12/2024',
      'Signature of applicant'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a balance confirmation letter (IBAN, available balance): null', () => {
    const text = lines(
      'SAMPLE BANK PJSC',
      'BALANCE CONFIRMATION',
      'To whom it may concern',
      'We confirm that SAMPLE TRADING LLC maintains a current account with us.',
      'Account Number 1234567890',
      'IBAN AE070331234567890123456',
      'Available Balance AED 250,000.00',
      'Value Date 15/03/2024',
      'This letter is issued at the request of the customer.'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it.each([
    ['a VAT201 code', 'VAT201 - VAT Return Form'],
    ['a RETURN heading line', 'Corporate Tax Return'],
  ])('an FTA return naming a certificate, by %s: null', (_name, heading) => {
    const text = lines(
      'Federal Tax Authority',
      heading,
      'Tax Registration Number (TRN) 100123456700003',
      'Tax Registration Certificate attached',
      'Tax Period 01/01/2024 - 31/03/2024'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('an FTA payment receipt (TRN, VAT, no certificate): null', () => {
    const text = lines(
      'Federal Tax Authority',
      'Payment Receipt',
      'Tax Registration Number 100123456700003',
      'Tax type Value Added Tax',
      'Amount paid AED 5,000.00'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a RESIDENCE heading below the top of the page: null', () => {
    const text = lines(
      'SAMPLE TRADING LLC',
      'Employee file',
      CLAUSES,
      'Residence',
      'U.I.D No 123456789',
      'Sponsor SAMPLE TRADING LLC',
      'Profession MANAGER'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('an APPLICATION FOR RESIDENCE with visa fields: null', () => {
    const text = lines(
      'APPLICATION FOR RESIDENCE',
      'Applicant JOHN SAMPLE',
      'U.I.D No 123456789',
      'Sponsor SAMPLE TRADING LLC',
      'Profession MANAGER',
      'Place of Issue DUBAI'
    );
    expect(detectDocType(text)).toBeNull();
  });
});

describe('detectDocType: visa applications and cancellations', () => {
  const FIELDS = lines(
    'Sponsor SAMPLE TRADING LLC',
    'Profession MANAGER',
    'Place of Issue DUBAI'
  );
  const AR_FIELDS = lines(
    'الكفيل: شركة تجريبية',
    'المهنة: مدير',
    'رقم الملف: ٢٠١/٢٠٢٣/١٢٣٤٥٦٧'
  );

  it.each([
    ['RESIDENCE VISA APPLICATION', lines('RESIDENCE VISA APPLICATION', FIELDS)],
    [
      'Residence Permit Application',
      lines('Residence Permit Application', FIELDS),
    ],
    [
      'طلب إقامة above APPLICATION FOR RESIDENCE',
      lines(
        'طلب إقامة',
        'APPLICATION FOR RESIDENCE',
        'Sponsor / الكفيل SAMPLE TRADING LLC',
        'Profession / المهنة MANAGER',
        'File No / رقم الملف 201/2023/1234567'
      ),
    ],
    ['طلب إقامة, Arabic only', lines('طلب إقامة', AR_FIELDS)],
    ['استمارة طلب تأشيرة إقامة', lines('استمارة طلب تأشيرة إقامة', AR_FIELDS)],
    [
      'APPLICATION FORM above RESIDENCE',
      lines('APPLICATION FORM', 'RESIDENCE', FIELDS),
    ],
    [
      'APPLICATION FORM above RESIDENCE VISA',
      lines('APPLICATION FORM', 'RESIDENCE VISA', FIELDS),
    ],
    [
      'RESIDENCE VISA above APPLICATION',
      lines('RESIDENCE VISA', 'APPLICATION', FIELDS),
    ],
    [
      'RESIDENCE VISA CANCELLATION',
      lines('RESIDENCE VISA CANCELLATION', 'U.I.D No 123456789', FIELDS),
    ],
  ])('%s: null', (_name, text) => {
    expect(detectDocType(text)).toBeNull();
  });

  it('the RESIDENCE of a refused "Residence Visa No." is no heading', () => {
    const text = lines(
      'SALARY CERTIFICATE',
      'Residence Visa No. 201/2023/1234567',
      'Sponsor SAMPLE TRADING LLC',
      'Profession MANAGER'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a one-word Arabic heading refuses a mention word before it', () => {
    expect(detectDocType(lines('صورة إقامة', AR_FIELDS))).toBeNull();
    expect(typeOf(lines('إقامة', AR_FIELDS))).toBe('visa');
  });

  it('a visa MRZ still makes a visa beside a form word', () => {
    const text = lines(
      'RESIDENCE VISA',
      'Application No 123456',
      FIELDS,
      'V<ARESAMPLE<<JOHN<<<<<<<<<<<<<<<<<<<<<<<<<<<',
      'Z1234567<8UTO9001011M2512315<<<<<<<<<<<<<<<<'
    );
    expect(typeOf(text)).toBe('visa');
  });

  it('a licence CANCELLATION heading is not a licence', () => {
    const text = lines(
      'Department of Economy and Tourism',
      'TRADE LICENSE CANCELLATION',
      'License No. 123456',
      'Trade Name: SAMPLE GENERAL TRADING L.L.C',
      'Legal Type: Limited Liability Company (LLC)',
      'Activities: General Trading'
    );
    expect(detectDocType(text)).toBeNull();
  });
});

describe('detectDocType: passport details on forms and tables', () => {
  const DETAILS = lines(
    'Full Name JOHN SAMPLE',
    'Passport',
    'Nationality UTOPIAN',
    'Date of Birth 01/01/1990',
    'Date of Issue 01/01/2020',
    'Date of Expiry 31/12/2029'
  );

  it.each([
    'CUSTOMER DUE DILIGENCE',
    'CUSTOMER INFORMATION SHEET',
    'EMPLOYEE DETAILS',
    'نموذج اعرف عميلك',
  ])('a %s page with a Passport line: null', (heading) => {
    expect(detectDocType(lines(heading, DETAILS))).toBeNull();
  });

  it('a PASSPORT / DECLARATION OF LOSS: null', () => {
    const text = lines(
      'PASSPORT',
      'DECLARATION OF LOSS',
      'Full Name JOHN SAMPLE',
      'Nationality UTOPIAN',
      'Date of Birth 01/01/1990   Place of Birth ZENITH',
      'Date of Issue 01/01/2020   Date of Expiry 31/12/2029'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a shareholder table extracted one cell per line: null', () => {
    const text =
      'LIST OF SHAREHOLDERS\nName\nJOHN SMITH\nNationality\nUTOPIAN\nPassport\nZ1234567\nDate of Birth\n01/01/1980\nDate of Expiry\n01/01/2030';
    expect(detectDocType(text)).toBeNull();
  });

  it('AUTHORISED SIGNATORIES above a Passport line: null', () => {
    const text = lines(
      'AUTHORISED SIGNATORIES',
      'Passport',
      'Nationality UTOPIAN',
      'Date of Birth 01/01/1990',
      'Date of Expiry 31/12/2029'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a data page without its MRZ still reads by its own labels', () => {
    const text = lines(
      'PASSPORT',
      'Type',
      'P',
      'Surname',
      'SAMPLE',
      'Given Names',
      'JOHN',
      'Nationality UTOPIAN',
      'Date of Birth 01 JAN 1990',
      'Date of Expiry 01 JAN 2030',
      'Signature'
    );
    expect(typeOf(text)).toBe('passport');
  });
});

describe('detectDocType: letters naming debits and credits', () => {
  it('a balance certificate (fixed deposit, direct debit, four dates): null', () => {
    const text = lines(
      'SAMPLE BANK PJSC',
      'BALANCE CERTIFICATE',
      'To whom it may concern',
      'We certify that SAMPLE TRADING LLC holds the accounts below.',
      'Account Number 1234567890   IBAN AE070331234567890123456',
      'Available Balance AED 250,000.00   Value Date 15/03/2024',
      'Fixed Deposit AED 100,000.00 opened 01/01/2024 maturing 01/01/2025',
      'Direct debit mandate registered on 10/02/2024',
      'Issued on 16/03/2024'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it.each([
    [
      'on their own lines',
      lines(
        'Debit card ending 1234 issued 01/01/2023',
        'Credit card limit AED 20,000 issued 05/05/2023'
      ),
    ],
    [
      'on one line',
      'Debit card: nil   Credit card: AED 20,000 limit since 05/05/2023',
    ],
  ])('a liability letter naming cards %s: null', (_name, cards) => {
    const text = lines(
      'SAMPLE BANK PJSC',
      'LIABILITY LETTER',
      'To whom it may concern',
      'Account Number 1234567890',
      'IBAN AE070331234567890123456',
      'Available Balance AED 12,000.00',
      'Value Date 01/03/2024',
      cards,
      'Personal loan nil as of 01/03/2024, account opened 02/02/2020'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a statement table extracted one cell per line keeps its columns', () => {
    const text = lines(
      'SAMPLE BANK PJSC',
      'IBAN AE070331234567890123456',
      'Opening Balance 10,000.00',
      'Date',
      'Description',
      'Debit',
      'Credit',
      'Balance',
      '02/01/2024 SALARY 5,000.00 15,000.00',
      '05/01/2024 RENT 3,000.00 12,000.00',
      '09/01/2024 TRANSFER 1,000.00 11,000.00',
      '15/01/2024 REFUND 1,000.00 12,000.00',
      'Closing Balance 12,000.00'
    );
    expect(typeOf(text)).toBe('bank_statement');
  });
});

describe('detectDocType: a certificate whose return-period label wraps', () => {
  it.each([
    ['after FIRST', lines('First', 'VAT Return', '01/01/2018 - 31/03/2018')],
    ['before PERIOD', lines('VAT Return', 'Period 01/01/2018 - 31/03/2018')],
  ])('VAT Return on a line of its own %s: VAT certificate', (_name, label) => {
    const text = lines(
      'Federal Tax Authority',
      'Certificate',
      'This is to certify that the person below is registered for Value Added Tax (VAT)',
      'Tax Registration',
      'Number 100123456700003',
      'Legal Name of Entity SAMPLE TRADING LLC',
      'Effective Date 01/01/2018',
      label,
      'Tax Period 01/01/2018 - 31/03/2018'
    );
    expect(typeOf(text)).toBe('vat_certificate');
  });
});

// A page of contract prose, long enough to push what follows off the top.
const CLAUSES = Array.from(
  { length: 12 },
  (_, i) =>
    `Article ${i + 1}: the parties agree that this clause binds them and their successors.`
).join('\n');

describe('detectDocType: titles count only at the top of a page', () => {
  it('a VAT certificate whose licence label wraps: VAT, not trade licence', () => {
    // The FTA layout: no "Registration Certificate" run, no TRN word, and
    // "Trade License" on a line of its own in the table.
    const text = lines(
      'Federal Tax Authority',
      'الهيئة الاتحادية للضرائب',
      'Certificate',
      'This is to certify that the person below is registered for Value Added Tax (VAT)',
      'Tax Registration',
      'Number 100123456700003',
      'Legal Name of Entity',
      'SAMPLE TRADING LLC',
      'Trade License',
      'License No. 123456',
      'Effective Date 01/01/2018'
    );
    expect(typeOf(text)).toBe('vat_certificate');
  });

  it('a corporate tax certificate from the FTA without its heading run', () => {
    const text = lines(
      'Federal Tax Authority',
      'Certificate',
      'This is to certify that the person below is registered for Corporate Tax',
      'Tax Registration',
      'Number 100123456700003',
      'Legal Name of Entity SAMPLE TRADING LLC',
      'License No. 123456'
    );
    expect(typeOf(text)).toBe('corporate_tax_certificate');
  });

  it('an MOA quoting its trade licence in the body: MOA', () => {
    const text = lines(
      'عقد تأسيس',
      'MEMORANDUM OF ASSOCIATION',
      'of SAMPLE TRADING L.L.C',
      CLAUSES,
      'The company holds a Trade License',
      'and a رخصة تجارية issued by the Department of Economy and Tourism,',
      'License No. 123456, legal form limited liability company,',
      'business activities general trading.'
    );
    expect(typeOf(text)).toBe('moa');
  });

  it('a POA quoting the trade licence in the body: POA', () => {
    const text = lines(
      'POWER OF ATTORNEY',
      'I, JOHN SAMPLE, manager of SAMPLE TRADING L.L.C, hereby appoint',
      'MARY SAMPLE as my attorney-in-fact to act on my behalf.',
      CLAUSES,
      'The company is registered under Commercial License',
      'رخصة تجارية, License No. 123456, issued by the Department of',
      'Economy and Tourism, legal form LLC, activities general trading.',
      'Notary Public'
    );
    expect(typeOf(text)).toBe('poa');
  });

  it('a DEWA bill naming the Ejari and the tenant: not Ejari', () => {
    const text = lines(
      'Dubai Electricity & Water Authority',
      'Ejari',
      'Tenant SAMPLE TRADING LLC',
      'Premises No 123456789',
      'Meter reading 012345',
      'Electricity consumption 1,234 kWh',
      'Amount due AED 650.00'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it('a licence heading with fewer than three licence details: null', () => {
    const text = lines('رخصة تجارية', 'الاسم التجاري: شركة تجريبية', CLAUSES);
    expect(detectDocType(text)).toBeNull();
  });

  it("a bundle's second document starts a page, so its title still competes", () => {
    const text = [
      lines('MEMORANDUM OF ASSOCIATION', CLAUSES),
      TRADE_LICENCE,
    ].join('\f');
    expect(detectDocType(text)).toBeNull();
    expect(typeOf(lines('MEMORANDUM OF ASSOCIATION', CLAUSES))).toBe('moa');
  });
});

describe('detectDocType: OCR noise in titles', () => {
  it.each(['TRADE L1CENSE', 'COMMERCIAL LlCENSE', 'TRADE LI CENSE'])(
    '%s',
    (heading) => {
      expect(
        typeOf(
          lines(heading, 'Legal Type: LLC', 'Trade Name: SAMPLE', 'Activities')
        )
      ).toBe('trade_licence');
    }
  );

  it('PASSP0RT with a zero', () => {
    const text = lines(
      'PASSP0RT',
      'Type P   Country Code UTO',
      'Surname SAMPLE   Given Names JOHN',
      'Nationality UTOPIAN',
      'Date of Birth 01 JAN 1990'
    );
    expect(typeOf(text)).toBe('passport');
  });
});

describe('detectDocType: no guess', () => {
  it('a bundle (passport MRZ, Emirates ID and licence): null', () => {
    const text = lines(
      'KYC docs',
      'PASSPORT',
      'Surname ERIKSSON   Given Names ANNA MARIA',
      'Nationality UTOPIAN   Date of Birth 12 AUG 1974',
      'Place of Birth ZENITH   Date of Expiry 15 APR 2012',
      ICAO_TD3,
      EMIRATES_ID,
      'COMMERCIAL LICENSE',
      'License No. 123456'
    );
    expect(detectDocType(text)).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   \n\t  '],
    ['short', 'Passport'],
    [
      'random',
      'Lorem ipsum dolor sit amet, consectetur adipiscing elit. 12345 qwerty',
    ],
  ])('%s text', (_name, text) => {
    expect(detectDocType(text)).toBeNull();
  });

  it('reads only the first 30,000 characters', () => {
    const filler = 'x '.repeat(15_000);
    expect(typeOf(filler + VISA)).toBeNull();
    expect(typeOf(VISA + filler)).toBe('visa');
  });
});

describe('DETECTED_DOC_LABELS', () => {
  it("matches the desk's built-in label for every shared key", () => {
    const shared = Object.keys(DETECTED_DOC_LABELS).filter(
      (k) => k in BUILTIN_DOC_LABELS
    );
    expect(shared.length).toBeGreaterThan(0);
    for (const key of shared) {
      expect(DETECTED_DOC_LABELS[key as keyof typeof DETECTED_DOC_LABELS]).toBe(
        BUILTIN_DOC_LABELS[key]
      );
    }
  });

  it('covers every desk built-in type', () => {
    for (const key of Object.keys(BUILTIN_DOC_LABELS)) {
      expect(DETECTED_DOC_LABELS).toHaveProperty(key);
    }
  });
});
