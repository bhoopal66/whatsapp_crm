/**
 * Ordinary text that looks like a disguised identifier stays as it was
 * typed; identifiers in the same characters do not.
 */
import { describe, expect, it } from 'vitest';

import { matchView } from '@/lib/text/disguise';

import { containsRawIdentifier, maskLongRuns, redact } from './redact';

const keycaps = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    [...String(from + i)].map((d) => `${d}️⃣`).join('')
  );

function kept(texts: readonly string[]) {
  it.each(texts)('keeps %s', (text) => {
    for (const t of [text, `please ${text} thanks`]) {
      expect(redact(t).text).toBe(t);
      expect(containsRawIdentifier(t)).toBe(false);
    }
  });
}
/** At most `left` digits survive, and the guard accepts the result. */
function redacted(texts: readonly string[], left = 0) {
  it.each(texts)('redacts %s', (text) => {
    for (const t of [text, `please ${text} thanks`]) {
      expect(containsRawIdentifier(t)).toBe(true);
      const out = redact(t).text;
      expect(out).toContain('[');
      expect(matchView(out).text.replace(/\D/g, '').length).toBeLessThanOrEqual(
        left
      );
      expect(containsRawIdentifier(out)).toBe(false);
    }
  });
}

describe('amounts: ranges, years, lists, European grouping', () => {
  kept([
    'loan from AED 50000 - 500000',
    '50000 - 500000 AED',
    'AED 10000-20000',
    'AED 10000–20000',
    'AED 50 000 - 500 000',
    'turnover 2023: 1500000, 2024: 1800000',
    'turnover 2023: 1500000\n2024: 1800000',
    'year 2022 = 1500000',
    '100000;200000',
    '100000,200000,300000',
    '1.500.000,00',
    keycaps(1, 9).join(' '),
    keycaps(1, 9).join(''),
    keycaps(1, 10).join('\n'),
    keycaps(1, 9)
      .map((k) => `${k} item`)
      .join('\n'),
  ]);
  redacted([
    ...['-', ';', ',', ':', '=', '.', ' - ', '; ', ' '].map((s) =>
      ['784', '1990', '1234567', '1'].join(s)
    ),
    ...[';', ':', ',', '-'].flatMap((s) => [
      ['4111', '1111', '1111', '1111'].join(s),
      ['AE07', '0331', '2345', '6789', '0123', '456'].join(s),
      `account no ${['1331', '2345', '6789', '00'].join(s)}`,
      `it is ${['1331', '2345', '6789', '01'].join(s)}`,
    ]),
    '050;123;4567',
    '0 5 0 1 2 3 4 5 6 7',
    'account no. 331.234.567',
    'account 331.234.567,00',
    'AED 03312345-67890',
    'AED 10331234-56789012',
    '10331234-56789012 AED',
    'AED 100000-200000-300000',
    '2023:1331:2345',
    '2012:12345678',
    '2012=12345678',
    '331.234.567.890',
    keycaps(1, 9).join('').replace('1', '2'),
  ]);
  it('maskLongRuns reads the same', () => {
    for (const t of [keycaps(1, 9).join(''), '100000;200000', 'AED 1-2'])
      expect(maskLongRuns(t, '[ID]')).toBe(t);
    expect(maskLongRuns('x 1331;2345;6789 y', '[ID]')).toBe('x [ID] y');
  });
});

describe('licences: costs, dates and years are not the number', () => {
  kept([
    'license cost 15000 AED',
    'license cost 15000',
    'license fee 10,000',
    'license amt 15000',
    'TL amt 25000',
    'licence rs 15000',
    'licence val 12000',
    'TL exp 27/09/2026',
    'trade license date 2019-05-01',
    'licence valid 2026-2027',
    'licence renewed 2025',
    'license price AED 12,500',
    'LICENSE COST 15000 AED',
    'LICENSE FEE 10,000',
    'TL EXP 27/09/2026',
    'LICENCE VALID 2026-2027',
    'license fee 15000',
    'Licence Fee 15000',
    'license exp 15 03 2026',
  ]);
  redacted([
    'trade license 123456',
    'license no CN-1234567',
    'TL: 7 8 9 1 2 3',
    'Tl: 7 8 9 1 2 3',
    'trade licence CN 7 8 9 1 2 3',
    'TRADE LICENCE NO: CN 1 2 3 4 5 6',
    'licence tl 7 8 9 1 2 3',
    'trade licence cn 1234567',
    'license no cn 7 8 9 1 2 3',
    'licence Cn-1234567',
    'trade licence no is cn 1234567',
    'tl: dm 7 8 9 1 2 3',
  ]);
});

describe('account and passport labels', () => {
  kept([
    'account 500000 AED',
    'account 500000 dhs',
    'passport 2027 2028',
    'passport by 2027-2028',
    'passport is valid 27/09/2026',
  ]);
  redacted([
    'account no 500000123',
    'account no 500000',
    'account number: 500000',
    'account: 500000',
    'account 012345',
    'account 123456',
    'account 500000',
    'acc 500000',
    'salary account 123456',
    // Money before the label names the account's currency, not an amount.
    'AED account 654321',
    'my AED account 482913',
    'Dhs account 123456',
    'balance account 500000',
    'account 5 0 0 0 0 1',
    'account 5000001',
    'acc: 1234567',
    'passport N1234567',
    'passport no N 12:34 567',
    'passport no N1,234,567',
    'passport 1234 5678',
  ]);
  // A small grouped amount beside it does not make six digits money.
  redacted(['account 123456, fee 2,000'], 4);
  // An amount beside it stays (7 digits), the account does not.
  redacted(
    [
      'transfer 1,500,000 to account 123456',
      'account 500000, turnover 1,500,000',
    ],
    7
  );
});

describe('65,536 characters never hold the event loop', () => {
  it.each([
    ['range', 'AED 1-'],
    ['range of spaces', 'AED 1 000   -   '],
    ['range after', '1 000 - 1 000 000   '],
    ['european', '1.000'],
    ['european dots', '111.111.111,'],
    ['amount list', '100;'],
    ['amount list, long', '100000,'],
    ['year rows', '2023: 1500000\n'],
    ['year rows, spaces', '2023  =  1'],
    ['year pairs', '2026-'],
    ['year pairs, spaces', '2026  '],
    ['licence', 'licence CN-'],
    ['licence digits', 'TL A 1 1'],
    ['accounts', 'acc 500000 '],
    ['keycaps', '1️⃣'],
    ['keycap list', keycaps(1, 8).join('    ')],
    ['keycap gaps', '1️⃣ ⃣ ⃣'],
  ])('%s', (_label, unit) => {
    const text = unit.repeat(Math.ceil(65_536 / unit.length));
    let best = Infinity;
    for (let i = 0; i < 2 && best >= 2000; i++) {
      const t0 = performance.now();
      redact(text);
      containsRawIdentifier(text);
      best = Math.min(best, performance.now() - t0);
    }
    expect(best).toBeLessThan(2000);
  });
});
