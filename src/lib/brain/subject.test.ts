/**
 * 387: the subject key helpers and SUBJECT_KEY_RE, the JS mirror of the
 * SQL CHECK. A key the helpers build must pass it; one it refuses gives null.
 */
import { describe, expect, it } from 'vitest';

import { PIN_KINDS } from '@/lib/cases/bank-workspaces';

import { SUBJECT_KEY_RE, pinSubject, stageSubject } from './subject';

const UUID = 'abcdef01-2345-4678-89ab-cdef01234567';
const at = new Date('2026-12-01T10:00:00Z');

describe('stageSubject', () => {
  it('builds stage:<uuid>, lowercasing it', () => {
    expect(stageSubject(UUID, at)).toEqual({ key: `stage:${UUID}`, at });
    expect(stageSubject(UUID.toUpperCase(), at)).toEqual({
      key: `stage:${UUID}`,
      at,
    });
  });

  it('is null for a non-uuid case id or an invalid date', () => {
    expect(stageSubject('case-1', at)).toBeNull();
    expect(stageSubject(`${UUID}0`, at)).toBeNull();
    expect(stageSubject(UUID, new Date('nope'))).toBeNull();
  });
});

describe('pinSubject', () => {
  it('builds pin:<bank>:<kind> for every pin kind', () => {
    for (const kind of PIN_KINDS)
      expect(pinSubject('ADCB', kind, at)).toEqual({
        key: `pin:ADCB:${kind}`,
        at,
      });
  });

  it('is null when the bank code or kind would fail the pattern', () => {
    expect(pinSubject('', 'product_rules', at)).toBeNull();
    expect(pinSubject('AD CB', 'product_rules', at)).toBeNull();
    expect(pinSubject('AD:CB', 'product_rules', at)).toBeNull();
    expect(pinSubject('B'.repeat(65), 'product_rules', at)).toBeNull();
    expect(pinSubject('ADCB', 'Product', at)).toBeNull();
    expect(pinSubject('ADCB', 'k'.repeat(41), at)).toBeNull();
  });
});

describe('SUBJECT_KEY_RE', () => {
  it.each([
    `stage:${UUID}`,
    'pin:ADCB:product_rules',
    `pin:${'B'.repeat(64)}:${'k'.repeat(40)}`,
    'pin:x:_',
    'pin:بنك:known_pitfalls',
  ])('accepts %s', (key) => expect(SUBJECT_KEY_RE.test(key)).toBe(true));

  it.each([
    '',
    'stage:',
    `stage:${UUID.toUpperCase()}`,
    `stage:${UUID.replace(/-/g, '')}`,
    `stage:${UUID} `,
    `xstage:${UUID}`,
    'pin::product_rules',
    'pin:ADCB:',
    'pin:ADCB',
    'pin:AD CB:product_rules',
    'pin:AD\tCB:product_rules',
    'pin:AD CB:product_rules',
    'pin:AD\u0085CB:product_rules',
    'pin:A:B:product_rules',
    `pin:${'B'.repeat(65)}:product_rules`,
    `pin:ADCB:${'k'.repeat(41)}`,
    'pin:ADCB:product-rules',
    'pin:ADCB:Product_rules',
    'pin:ADCB:product_rules\n',
    'note:ADCB:product_rules',
  ])('refuses %j', (key) => expect(SUBJECT_KEY_RE.test(key)).toBe(false));
});
