import { describe, expect, it } from 'vitest';

import {
  addDays,
  daysUntil,
  expiryTone,
  parseExpiringBody,
  parseExpiringRows,
} from './expiring';

const ROW = {
  file_id: 'f1',
  case_id: 'k1',
  doc_key: 'trade_licence',
  expires_on: '2026-12-20',
  case_number: 'TC-26-04271-RAK',
  ref_number: null,
  bank_code: 'RAK',
  contact_id: 'c1',
  customer_name: 'Kite LLC',
};

describe('parseExpiringRows', () => {
  it('keeps a well-formed row and drops malformed ones', () => {
    expect(parseExpiringRows([ROW])).toEqual([
      {
        fileId: 'f1',
        caseId: 'k1',
        docKey: 'trade_licence',
        expiresOn: '2026-12-20',
        caseNumber: 'TC-26-04271-RAK',
        refNumber: null,
        bankCode: 'RAK',
        contactId: 'c1',
        customer: 'Kite LLC',
      },
    ]);
    expect(
      parseExpiringRows([{ ...ROW, customer_name: null }])[0].customer
    ).toBe(null);
    expect(
      parseExpiringRows([
        { ...ROW, expires_on: '20/12/2026' },
        { ...ROW, file_id: null },
        { ...ROW, doc_key: '' },
        'junk',
      ])
    ).toEqual([]);
    expect(parseExpiringRows(null)).toEqual([]);
  });
});

describe('parseExpiringBody', () => {
  it('reads the route answer back, with the customer and flags', () => {
    const body = parseExpiringBody({
      rows: [
        {
          fileId: 'f1',
          caseId: 'k1',
          docKey: 'passport',
          expiresOn: '2026-12-10',
          caseNumber: null,
          refNumber: 'SUB-26-00012',
          bankCode: null,
          contactId: null,
          customer: 'Kite LLC',
        },
        { fileId: 'f2' },
      ],
      truncated: true,
      unavailable: false,
    });
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({
      docKey: 'passport',
      refNumber: 'SUB-26-00012',
      customer: 'Kite LLC',
    });
    expect(body.truncated).toBe(true);
    expect(parseExpiringBody({ unavailable: true })).toEqual({
      rows: [],
      truncated: false,
      unavailable: true,
    });
  });
});

describe('dates', () => {
  it('counts calendar days, negative once expired, across months', () => {
    expect(daysUntil('2026-12-20', '2026-12-16')).toBe(4);
    expect(daysUntil('2026-12-16', '2026-12-16')).toBe(0);
    expect(daysUntil('2026-12-11', '2026-12-16')).toBe(-5);
    expect(daysUntil('2027-01-15', '2026-12-16')).toBe(30);
    expect(addDays('2026-12-16', 30)).toBe('2027-01-15');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
  });

  it('tones expired, within a week, and later', () => {
    expect([-1, 0, 7, 8].map(expiryTone)).toEqual([
      'expired',
      'soon',
      'soon',
      'later',
    ]);
  });
});
