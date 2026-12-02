import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CASE_ROLES } from '@/lib/cases/types';

import { ACCOUNT_ROLES } from './roles';

/*
 * Three role vocabularies live side by side in the database
 * (docs/agents/auth-roles.md, "Role vocabularies"):
 *
 *   - the ACCOUNT role, stored in profiles.account_role
 *     (owner, admin, team_leader, agent, viewer, bank_guest);
 *   - the CASE role, never stored, translated from it by case_account_role,
 *     case_role and brain_actor_role (owner -> super_admin, team_leader ->
 *     team_lead, plus coordinator);
 *   - per-feature GRANT roles in their own tables (vault_roles,
 *     memory_acl), which also say super_admin and admin.
 *
 * Mixing them fails silently: profiles.account_role::text = 'super_admin'
 * is never true, and case_account_role(...) = 'owner' is never true, so a
 * check written that way quietly denies everyone (or lets a branch never
 * run). This reads every migration and fails on either mix.
 */

const DIR = join(process.cwd(), 'supabase/migrations');
const MIGRATIONS = readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => ({ file: f, sql: readFileSync(join(DIR, f), 'utf8') }));

/** `= 'x'`, `<> 'x'`, `IS [NOT] DISTINCT FROM 'x'`, `[NOT] IN (...)`, `= ANY (ARRAY[...])`. */
const COMPARISON =
  /\s*(?:=|<>|!=|IS\s+(?:NOT\s+)?DISTINCT\s+FROM)\s*(?:ANY\s*\(\s*(?:ARRAY\s*\[([^\]]*)\]|'\{([^}]*)\}')[^)]*\)|''([a-z_]+)''|'([^']*)')|\s*(?:NOT\s+)?IN\s*\(([^()]*)\)/iy;

/** The account role as stored: `account_role`, `p.account_role`, a text cast. */
const ACCOUNT_LHS =
  /(?<![a-z_])(?:[a-z_]+\.)?account_role(?![a-z_])(?:::text)?/gi;

/** A translated case role: the call, optionally inside `coalesce(..., '')`. */
const CASE_LHS =
  /(?<![a-z_])(?:public\.)?(?:case_account_role|case_role|brain_actor_role)\s*\([^()]*\)(?:\s*,\s*'[^']*'\s*\))?/gi;

interface Mixed {
  file: string;
  line: number;
  literal: string;
}

/**
 * Every literal compared with something matched by `lhs`, that is not in
 * `allowed`. Exported shape for the self-tests below.
 */
function mixedComparisons(
  file: string,
  sql: string,
  lhs: RegExp,
  allowed: ReadonlySet<string>
): Mixed[] {
  const out: Mixed[] = [];
  for (const m of sql.matchAll(lhs)) {
    COMPARISON.lastIndex = m.index + m[0].length;
    const c = COMPARISON.exec(sql);
    if (!c) continue;
    // A single literal: c[3] written ''x'' inside dynamic SQL, else c[4].
    const single = c[3] ?? c[4];
    const list = c[1] ?? c[5] ?? (single !== undefined ? `'${single}'` : '');
    const literals =
      c[2] !== undefined
        ? c[2].split(',').map((x) => x.trim())
        : [...list.matchAll(/'{1,2}([^']+)'{1,2}/g)].map((x) => x[1]);
    for (const literal of literals)
      if (!allowed.has(literal))
        out.push({
          file,
          line: sql.slice(0, m.index).split('\n').length,
          literal,
        });
  }
  return out;
}

const ACCOUNT = new Set<string>(ACCOUNT_ROLES);
const CASE = new Set<string>(CASE_ROLES);

const scan = (lhs: RegExp, allowed: ReadonlySet<string>) =>
  MIGRATIONS.flatMap((m) => mixedComparisons(m.file, m.sql, lhs, allowed));

/** How many comparisons a scan reads: proof it still finds them at all. */
const checked = (lhs: RegExp) =>
  MIGRATIONS.reduce(
    (n, m) =>
      n +
      mixedComparisons(m.file, m.sql, lhs, new Set<string>()).length,
    0
  );

describe('the stored account role', () => {
  it('is compared only with names it can hold', () => {
    expect(scan(ACCOUNT_LHS, ACCOUNT)).toEqual([]);
    // Hundreds today: a scanner that stopped matching would pass silently.
    expect(checked(ACCOUNT_LHS)).toBeGreaterThan(200);
  });

  it('has exactly the values of lib/auth/roles.ts', () => {
    const all = MIGRATIONS.map((m) => m.sql).join('\n');
    const created =
      /CREATE TYPE\s+(?:public\.)?account_role_enum AS ENUM\s*\(([^)]*)\)/i.exec(
        all
      );
    const added = [
      ...all.matchAll(
        /ALTER TYPE\s+(?:public\.)?account_role_enum ADD VALUE IF NOT EXISTS '([a-z_]+)'/gi
      ),
    ].map((x) => x[1]);
    const values = [
      ...[...(created?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((x) => x[1]),
      ...added,
    ];
    expect([...new Set(values)].sort()).toEqual([...ACCOUNT_ROLES].sort());
  });
});

describe('a translated case role', () => {
  it('is compared only with case role names', () => {
    expect(scan(CASE_LHS, CASE)).toEqual([]);
    expect(checked(CASE_LHS)).toBeGreaterThan(100);
  });
});

describe('the scanner itself', () => {
  const account = (sql: string) =>
    mixedComparisons('t.sql', sql, ACCOUNT_LHS, ACCOUNT).map((x) => x.literal);
  const asCase = (sql: string) =>
    mixedComparisons('t.sql', sql, CASE_LHS, CASE).map((x) => x.literal);

  it('catches a case name compared with the stored account role', () => {
    expect(account("WHERE p.account_role::text = 'super_admin'")).toEqual([
      'super_admin',
    ]);
    expect(account("AND p.account_role IN ('owner', 'team_lead')")).toEqual([
      'team_lead',
    ]);
    expect(
      account("p.account_role::text = any (array['admin', 'super_admin'])")
    ).toEqual(['super_admin']);
  });

  it('catches an account name compared with a translated case role', () => {
    expect(
      asCase("IF public.case_account_role(p_account, p_actor) = 'owner' THEN")
    ).toEqual(['owner']);
    expect(
      asCase(
        "coalesce(public.case_account_role(a, u), '') NOT IN ('super_admin', 'team_leader')"
      )
    ).toEqual(['team_leader']);
    expect(asCase("case_role(c.id, u) IS DISTINCT FROM 'viewer'")).toEqual([
      'viewer',
    ]);
  });

  it('passes the translation itself and correct checks', () => {
    expect(
      account(
        "SELECT CASE p.account_role::text WHEN 'owner' THEN 'super_admin' END"
      )
    ).toEqual([]);
    expect(account("WHEN p.account_role = 'owner' THEN 'super_admin'")).toEqual(
      []
    );
    expect(
      account(
        "AND p.account_role <> 'bank_guest' AND p.account_role IN ('owner', 'admin')"
      )
    ).toEqual([]);
    expect(
      asCase(
        "coalesce(public.case_account_role(p_account, p_actor) IN ('team_lead', 'admin', 'super_admin'), false)"
      )
    ).toEqual([]);
    // Inside dynamic SQL the literal is written ''x''.
    expect(account("' AND p.account_role <> ''bank_guest'''")).toEqual([]);
    expect(account("' AND p.account_role = ''team_lead'''")).toEqual([
      'team_lead',
    ]);
    // The enum type's name is not the column.
    expect(account("p_new_role account_role_enum = 'super_admin'")).toEqual([]);
  });
});
