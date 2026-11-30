import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { caseRefStatus, parseCaseRef, refMatchesQuery } from './ref-number';

describe('case numbers (356)', () => {
  it('reads NEW and SUB numbers', () => {
    expect(parseCaseRef('NEW-26-00012')).toEqual({
      status: 'new',
      year: '26',
      seq: 12,
    });
    expect(parseCaseRef('SUB-26-123456')).toEqual({
      status: 'submitted',
      year: '26',
      seq: 123456,
    });
    for (const bad of [
      null,
      '',
      'TC-26-00012-RAK',
      'NEW-26-12',
      'new-26-00012',
    ])
      expect(parseCaseRef(bad)).toBeNull();
    expect(caseRefStatus('SUB-26-00012')).toBe('submitted');
    expect(caseRefStatus(null)).toBeNull();
  });

  it('finds a case by its number whatever prefix was typed', () => {
    const ref = 'SUB-26-00012';
    for (const q of [
      'SUB-26-00012',
      'NEW-26-00012',
      'new 26-12',
      '26-00012',
      '26-12',
    ])
      expect(refMatchesQuery(q, ref)).toBe(true);
    for (const q of ['26-13', '25-00012', 'SUB-26', 'Aisha', ''])
      expect(refMatchesQuery(q, ref)).toBe(false);
    expect(refMatchesQuery('26-12', null)).toBe(false);
  });

  it('reads the same format the migration enforces', () => {
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/356_case_ref_numbers.sql'),
      'utf8'
    );
    expect(sql).toContain("'^(NEW|SUB)-[0-9]{2}-[0-9]{5,}$'");
  });
});
