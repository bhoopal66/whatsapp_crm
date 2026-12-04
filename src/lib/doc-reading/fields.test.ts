import { describe, expect, it } from 'vitest';

import {
  DOC_TYPES,
  DOC_TYPE_DESCRIPTIONS,
  FIELD_NAMES,
  REQUIRED_FIELDS,
  detectFields,
  fieldsFor,
  parseMrz,
} from './fields';

const NOW = new Date('2026-12-01T00:00:00Z');

describe('REQUIRED_FIELDS', () => {
  it('names a known field for every kind, and describes every kind', () => {
    for (const t of DOC_TYPES) {
      expect(REQUIRED_FIELDS[t].length).toBeGreaterThan(0);
      for (const f of REQUIRED_FIELDS[t]) expect(FIELD_NAMES).toContain(f);
      expect(DOC_TYPE_DESCRIPTIONS[t]).toBeTruthy();
    }
  });
});

describe('detectFields', () => {
  it('reads an Emirates ID, Western or Arabic-Indic digits', () => {
    const text = [
      'United Arab Emirates  Resident Identity Card',
      'ID Number 784-1985-1234567-1',
      'Name: Ahmed Ali Hassan',
      'Nationality: Egypt',
      'Expiry Date 12/05/2028',
    ].join('\n');
    const d = detectFields(text, NOW);
    expect(d.candidates[0]).toBe('emirates_id');
    expect(d.fields).toMatchObject({
      id_number: '784-1985-1234567-1',
      name: 'Ahmed Ali Hassan',
      nationality: 'Egypt',
      expiry_date: '12/05/2028',
    });
    expect(d.missing).toEqual([]);

    const arabic = detectFields('Emirates ID ٧٨٤-١٩٨٥-١٢٣٤٥٦٧-١', NOW);
    expect(arabic.fields.id_number).toBe('784-1985-1234567-1');
    expect(arabic.missing).toEqual(['name', 'nationality', 'expiry_date']);
  });

  it('reads a passport from its MRZ', () => {
    const text = [
      'PASSPORT',
      'P<GBRSMITH<<JOHN<PAUL<<<<<<<<<<<<<<<<<<<<<<<',
      '1234567897GBR8501017M3001012<<<<<<<<<<<<<<04',
    ].join('\n');
    const d = detectFields(text, NOW);
    expect(d.candidates[0]).toBe('passport');
    expect(d.fields).toMatchObject({
      passport_number: '123456789',
      surname: 'SMITH',
      given_names: 'JOHN PAUL',
      date_of_birth: '1985-01-01',
      expiry_date: '2030-01-01',
    });
    expect(d.missing).toEqual([]);
  });

  it('parses an MRZ with spaces OCR put in', () => {
    const m = parseMrz(
      'P < GBR SMITH << JOHN\n123456789 7 GBR 0101017 F 3001012 <<<<04',
      NOW
    );
    expect(m?.dateOfBirth).toBe('2001-01-01');
    expect(m?.givenNames).toBe('JOHN');
  });

  it('reads a trade licence', () => {
    const d = detectFields(
      'Department of Economic Development\nCommercial License\nLicense No: 123456\nTrade Name: Al Noor Trading LLC\nExpiry Date 01-Feb-2027',
      NOW
    );
    expect(d.candidates[0]).toBe('trade_licence');
    expect(d.fields).toMatchObject({
      licence_number: '123456',
      company_name: 'Al Noor Trading LLC',
      expiry_date: '01-Feb-2027',
    });
  });

  it('reads a bank statement', () => {
    const d = detectFields(
      'Emirates NBD\nStatement of Account\nIBAN AE07 0331 2345 6789 0123 456\nPeriod: 01/01/2026 to 31/03/2026\nOpening balance 1,000.00',
      NOW
    );
    expect(d.candidates[0]).toBe('bank_statement');
    expect(d.fields).toMatchObject({
      account_or_iban: 'AE070331234567890123456',
      period: '01/01/2026 to 31/03/2026',
      bank_name: 'Emirates NBD',
    });
    expect(d.missing).toEqual([]);
  });

  it('reads a visa and says what is missing', () => {
    const d = detectFields('RESIDENCE VISA\nFile No 201/2024/1234567', NOW);
    expect(d.candidates[0]).toBe('visa');
    expect(d.fields.file_number).toBe('201/2024/1234567');
    expect(d.missing).toEqual(['name', 'expiry_date']);
  });

  it('names no kind for text with no keyword', () => {
    expect(detectFields('lorem ipsum', NOW)).toEqual({
      candidates: [],
      fields: {},
      missing: [],
    });
    expect(detectFields('', NOW).candidates).toEqual([]);
  });

  it('clips long values', () => {
    const d = detectFields(`Emirates ID\nName: ${'A'.repeat(300)}`, NOW);
    expect(d.fields.name!.length).toBeLessThanOrEqual(120);
  });
});

describe('fieldsFor', () => {
  it('reads the details of a kind the rules did not rank first', () => {
    const r = fieldsFor('visa', 'Name: Sara Khan\nValid until 01/01/2027', NOW);
    expect(r.fields).toMatchObject({
      name: 'Sara Khan',
      expiry_date: '01/01/2027',
    });
    expect(r.missing).toEqual(['file_number']);
  });
});
