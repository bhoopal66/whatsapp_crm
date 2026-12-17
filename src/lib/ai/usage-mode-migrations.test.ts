import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Every migration that restates ai_usage_log's mode CHECK does it only
// while the list lacks the mode that file adds; 290 instead adds its mode
// to whatever list it finds, and likewise only while it is missing (a
// re-run moved 'kb_learn' to the end of the list, rebuilding the CHECK
// over the whole table for nothing). Files are re-runnable and applied by hand, so
// an unguarded restatement re-run on a live database narrows a later
// file's list: NOT VALID lets the narrower CHECK in, its VALIDATE then
// fails, and every later mode's usage row is refused from then on
// (CLAUDE.md: re-running a file must not undo a later one).
const DIR = path.join(process.cwd(), 'supabase/migrations');
const ADD =
  /ADD CONSTRAINT ai_usage_log_mode_check\s+CHECK \(mode IN \(([^)]*)\)\)/;

const restating = readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .filter((f) =>
    readFileSync(path.join(DIR, f), 'utf8').includes(
      'ADD CONSTRAINT ai_usage_log_mode_check'
    )
  );

// Files that append their mode to the list they find (no restatement).
const APPENDING: Record<string, string> = {
  '290_': 'kb_learn',
  '429_': 'case_withdrawal',
  '432_': 'owner_draft',
  '436_': 'deal_room_summary',
  '452_': 'morning_brief',
};

describe('ai_usage_log mode list restatements', () => {
  it('finds them all', () => {
    expect(restating.length).toBeGreaterThanOrEqual(9);
  });

  it.each(restating)('%s never narrows a later list', (f) => {
    const sql = readFileSync(path.join(DIR, f), 'utf8');
    const appends = APPENDING[f.slice(0, 4)];
    if (appends) {
      // Adds its mode to the modes the current CHECK already names.
      expect(sql).toMatch(/regexp_matches\(v_def/);
      expect(sql).toContain(`UNION ALL SELECT '${appends}'`);
      expect(sql).toMatch(
        new RegExp(`IF v_def LIKE '%''${appends}''%' THEN\\s+RETURN;`)
      );
      return;
    }
    const m = ADD.exec(sql);
    expect(m, 'its mode list').not.toBeNull();
    const modes = [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
    const own = modes[modes.length - 1];
    // The guard: the restatement runs only while its own mode is missing.
    const guard = new RegExp(
      `IF NOT EXISTS \\(SELECT 1 FROM pg_constraint[\\s\\S]{0,300}` +
        `conname = 'ai_usage_log_mode_check'[\\s\\S]{0,200}` +
        `pg_get_constraintdef\\(oid\\) LIKE '%${own}%'\\) THEN[\\s\\S]*$`
    );
    expect(sql.slice(0, m!.index)).toMatch(guard);
  });
});
