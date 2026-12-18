import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 251 restates 246's case_csat_claim to add the shared daily cap. The two
// bodies must stay identical, so re-running either file in any order
// leaves the same function (CLAUDE.md: re-running must not undo a later
// migration).
const read = (f: string) =>
  readFileSync(join(process.cwd(), 'supabase/migrations', f), 'utf8');
const claimBody = (sql: string) => {
  const a = sql.indexOf('CREATE OR REPLACE FUNCTION public.case_csat_claim(');
  const b = sql.indexOf('$$;', sql.indexOf('AS $$', a)) + 3;
  expect(a).toBeGreaterThanOrEqual(0);
  return sql.slice(a, b);
};

describe('case_csat_claim in 246 and 251', () => {
  const in246 = claimBody(read('246_case_csat.sql'));
  const in251 = claimBody(read('251_case_csat_daily_cap.sql'));

  it('is the same body in both files', () => {
    expect(in251).toBe(in246);
  });

  it('counts HR messages, desk digests and its own requests against 3', () => {
    expect(in246).toContain('public.hr_automsg_outbox');
    expect(in246).toContain('public.desk_digest_outbox');
    expect(in246).toMatch(/>= 3;/);
  });
});
