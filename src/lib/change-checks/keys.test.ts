import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CHANGE_CHECK_BELL_TYPE, CHANGE_CHECK_KEYS } from './keys';
import { DOCS_REQUIRED_STAGES, MISSING_DOC_STATUSES } from './rules';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/427_change_checks.sql'),
  'utf8'
);

const quoted = (s: string) => [...s.matchAll(/'([^']*)'/g)].map((m) => m[1]);

describe('CHANGE_CHECK_KEYS', () => {
  it("equals 427's change_check_keys(), in order", () => {
    const fn =
      /FUNCTION public\.change_check_keys\(\)[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/.exec(
        SQL
      );
    expect(fn, 'change_check_keys() not found in 427').not.toBeNull();
    expect([...CHANGE_CHECK_KEYS]).toEqual(quoted(fn![1]));
  });

  it.each([
    'change_check_settings_key_check',
    'change_check_findings_key_check',
  ])('equals the %s list', (name) => {
    const check = new RegExp(
      `CONSTRAINT ${name} CHECK \\(check_key IN \\(([\\s\\S]*?)\\)\\)`
    ).exec(SQL);
    expect(check, `${name} not found in 427`).not.toBeNull();
    expect([...CHANGE_CHECK_KEYS]).toEqual(quoted(check![1]));
  });

  it('rings the bell type 427 adds', () => {
    expect(SQL).toContain(`'${CHANGE_CHECK_BELL_TYPE}'`);
  });
});

describe("427's record of the documents missing at a move", () => {
  it('is taken on a move to exactly DOCS_REQUIRED_STAGES', () => {
    const when =
      /TRIGGER change_check_stage_docs_take[\s\S]*?WHEN \(NEW\.to_stage IN \(([^)]*)\)\)/.exec(
        SQL
      );
    expect(when, 'the trigger condition not found in 427').not.toBeNull();
    expect(quoted(when![1])).toEqual([...DOCS_REQUIRED_STAGES]);
  });

  it('lists the documents in MISSING_DOC_STATUSES', () => {
    const fn =
      /FUNCTION private\.change_check_stage_docs_take\(\)[\s\S]*?d\.status IN \(([^)]*)\)/.exec(
        SQL
      );
    expect(fn, 'the trigger function not found in 427').not.toBeNull();
    expect(quoted(fn![1])).toEqual([...MISSING_DOC_STATUSES]);
  });
});
