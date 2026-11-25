/**
 * Identifiers typed with other characters. Every planted identifier, in
 * every disguise: the guard sees it, redaction removes it, and the guard
 * never refuses what redaction (with or without a cut) returns.
 */
import { describe, expect, it } from 'vitest';

import { containsSensitiveData } from '@/lib/kb/sensitive';
import { maskIdentifiers } from '@/lib/kb/learn';
import { cutOnToken, matchView } from '@/lib/text/disguise';

import { redactClipped } from './checks/common';
import { containsRawIdentifier, redact } from './redact';

const ch = (n: number) => String.fromCodePoint(n);
const PLANTED: ReadonlyArray<readonly [string, string, string[]]> = [
  ['Emirates ID', 'my id ', ['784', '1990', '1234567', '1']],
  ['card', 'card ', ['4111', '1111', '1111', '1111']],
  ['IBAN', 'iban ', ['AE07', '0331', '2345', '6789', '0123', '456']],
  ['mobile', 'call +', ['971', '50', '123', '4567']],
  ['local mobile', 'call ', ['050', '123', '4567']],
  ['account', 'account no ', ['0331', '234', '5678', '90']],
  ['bare account', 'it is ', ['0331', '2345', '6789', '01']],
  ['passport', 'passport no ', ['N1', '234', '567']],
  ['trade licence', 'trade licence no ', ['12', '34', '567']],
];
const SEPARATORS = [
  '',
  ' ',
  '-',
  '_',
  '|',
  ' | ',
  '/',
  '.',
  ',',
  '،',
  ':',
  '·',
  '•',
  ' - ',
  ...[
    0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xff0d, 0xfe63,
    0x00ad, 0x00a0, 0x2009, 0x202f, 0x3000, 0x200b, 0x200c, 0x200d, 0x200e,
    0x200f, 0x2060, 0x2066, 0x2069, 0xfeff, 0x0301, 0x2796, 0x2800,
  ].map(ch),
];
const DIGITS: ReadonlyArray<readonly [string, (s: string) => string]> = [
  ['ASCII', (s) => s],
  ...[0x0660, 0x06f0, 0x0966, 0xff10, 0x1d7ce].map(
    (zero) =>
      [
        `U+${zero.toString(16)}`,
        (s: string) => s.replace(/[0-9]/g, (d) => ch(zero + Number(d))),
      ] as const
  ),
  ['keycaps', (s) => s.replace(/[0-9]/g, (d) => `${d}️⃣`)],
  ['zero-width inside', (s) => s.replace(/([0-9])/g, '$1​')],
];
const CASES = PLANTED.flatMap(([name, before, parts]) =>
  SEPARATORS.flatMap((sep) =>
    DIGITS.map(([script, as]) => ({
      name: `${name} ${JSON.stringify(sep)} ${script}`,
      text: `please ${before}${as(parts.join(sep))} thanks`,
    }))
  )
);

describe('disguised identifiers', () => {
  it(`${CASES.length} disguises: seen, removed, and nothing left`, () => {
    const missed: string[] = [];
    for (const { name, text } of CASES) {
      const out = redact(text).text;
      if (!containsRawIdentifier(text)) missed.push(`guard: ${name}`);
      if (/\d/.test(matchView(out).text)) missed.push(`left: ${name}: ${out}`);
      if (containsRawIdentifier(out)) missed.push(`again: ${name}`);
      if (!out.startsWith('please ') || !out.endsWith(' thanks'))
        missed.push(`text around: ${name}: ${out}`);
    }
    expect(missed.slice(0, 20)).toEqual([]);
  });

  it.each([
    'john​@x.com',
    'é.ali＠x.com',
    '⁨+971⁩ 50 ‎123 4567',
    '784, 1990, 1234567, 1',
    '1234, 4111, 1111, 1111, 1111',
    'GB29|NWBK|6016|1331|9268|19',
    'AED 784 199 012 345',
    '784 199 012 345 AED',
    'AED 784,199,012,345',
    'AED 1234 5678 9012',
    '1234 5678 9012 dirham',
    'AED 1.0331234567890',
  ])('%s', (text) => {
    expect(containsRawIdentifier(text)).toBe(true);
    const out = redact(text).text;
    expect(matchView(out).text.replace(/\D/g, '').length).toBeLessThan(9);
    expect(containsRawIdentifier(out)).toBe(false);
  });

  it.each([
    'AED 1,250,000',
    'turnover 12,500,000 in 2024',
    'AED 150 000 000',
    '27–09–2026',
    'open 09:00-13:00 17:00-21:00',
    'fees are 500, 1000, 2000, 3000',
    'fees ٥٠٠ درهم – شهريًا',
  ])('leaves %s as it was typed', (text) => {
    expect(redact(text).text).toBe(text);
    expect(containsRawIdentifier(text)).toBe(false);
  });

  it('a cut never makes the guard refuse a request', () => {
    const pieces = [
      'AED 123456789 ',
      'AED 1234567890 ',
      '784–1990–1234567–1 ',
      '٠٥٠١٢٣٤٥٦٧ ',
      'a@b.co ',
      'ﷺ',
      'word ',
      '4111 1111 1111 1111 ',
      '27/09/2026 ',
      'account ',
      '12345678',
      '٬٥٠٠',
      '​',
      ' dirham ',
      '1,500,000,000 ',
    ];
    let seed = 11;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >> 16) % n;
    };
    for (let k = 0; k < 1500; k++) {
      let t = '';
      for (let i = 0; i < 14; i++) t += pieces[rnd(pieces.length)];
      const max = 20 + rnd(140);
      for (const tail of [false, true]) {
        const out = redactClipped(t, max, { tail });
        expect(out.length).toBeLessThanOrEqual(max);
        expect([out, containsRawIdentifier(out)]).toEqual([out, false]);
      }
    }
    expect(
      containsRawIdentifier(
        redactClipped(`AED 123456789 ${'x '.repeat(245)}`, 500, { tail: true })
      )
    ).toBe(false);
  });

  it('cuts outside numbers', () => {
    expect(cutOnToken('pay 4111 1111 1111 1111 now', 16)).toBe('pay…');
    expect(cutOnToken('pay 4111 1111 1111 1111 now', 14, true)).toBe('…now');
  });

  it('the knowledge-base screens read the same view', () => {
    for (const sep of ['–', '​', '_', ' | ', '·', ':'])
      for (const parts of [
        ['784', '1990', '1234567', '1'],
        ['4111', '1111', '1111', '1111'],
      ]) {
        expect(containsSensitiveData(parts.join(sep))).toBe(true);
        expect(maskIdentifiers(`x ${parts.join(sep)} y`)).not.toMatch(
          /1234567|1111/
        );
      }
  });
});
