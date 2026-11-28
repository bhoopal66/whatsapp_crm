import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Migration 353 closes the hash-taking invitation calls. The older files
// that grant them must do so only while the token wrappers (287) are
// missing, or re-applying one of them would reopen the hash form.
const read = (file: string) =>
  readFileSync(join(process.cwd(), 'supabase/migrations', file), 'utf8');

const OLDER = [
  '019_invitation_rpcs.sql',
  '099_leader_invites.sql',
  '105_workspace_archive.sql',
  '135_security_hardening.sql',
  '175_admin_only_invites.sql',
];

const GRANT =
  /GRANT EXECUTE ON FUNCTION public\.(peek|redeem)_invitation\(text\)/gi;

describe('353: the hash-taking invitation calls stay closed', () => {
  it.each(OLDER)('%s grants the hash form only before 287', (file) => {
    const sql = read(file);
    const grants = [...sql.matchAll(GRANT)];
    expect(grants.length).toBeGreaterThan(0);
    for (const g of grants) {
      const before = sql.slice(Math.max(0, g.index - 200), g.index);
      expect(before).toMatch(
        new RegExp(
          `IF to_regprocedure\\('public\\.${g[1].toLowerCase()}_invitation_token\\(text\\)'\\) IS NULL THEN\\s*$`
        )
      );
    }
  });

  it('353 revokes both from every client role, service_role included', () => {
    const sql = read('353_invitation_hash_calls_closed.sql');
    for (const fn of ['peek_invitation', 'redeem_invitation']) {
      expect(sql).toContain(
        `REVOKE ALL ON FUNCTION public.${fn}(text) FROM PUBLIC, anon, authenticated, service_role;`
      );
    }
  });
});
