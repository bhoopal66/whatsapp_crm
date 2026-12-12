// Pins the TS access mirrors to migration 122 by reading the SQL: the role
// list case_role can produce, the bodies of case_rule_can_read / _write /
// _reassign, view_case's audit rule and the refusal HINTs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  AUDITED_VIEWER_ROLES,
  canReadCase,
  canReassignCase,
  canWriteCase,
  isManagedExternally,
} from './access';
import { BANK_DASHBOARD_REFUSALS } from './dashboard';
import {
  CASE_REFUSALS,
  CASE_ROLES,
  FINAL_STAGES,
  OUTCOME_STAGES,
  STAGE_OUTCOMES,
} from './types';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/122_cases.sql'),
  'utf8'
);

/** The body of `CREATE OR REPLACE FUNCTION public.<name>(` up to its closing `$$;`. */
function body(name: string): string {
  const start = SQL.indexOf(`FUNCTION public.${name}(`);
  if (start < 0) throw new Error(`${name} not in 122`);
  const open = SQL.indexOf('$$', start);
  const close = SQL.indexOf('$$', open + 2);
  return SQL.slice(open + 2, close);
}

const quoted = (s: string): string[] =>
  [...s.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);

function ruleRoles(name: string): string[] {
  const m = /p_role IN \(([^)]*)\)/.exec(body(name));
  if (!m) throw new Error(`${name}: no role list`);
  return quoted(m[1]!);
}

describe('case access mirrors match migration 122', () => {
  it('CASE_ROLES are exactly the roles case_role can return', () => {
    const roles = [...body('case_role').matchAll(/THEN '([a-z_]+)'/g)].map(
      (m) => m[1]
    );
    expect(new Set(roles)).toEqual(new Set(CASE_ROLES));
  });

  it('canReadCase: case_rule_can_read is "any role"', () => {
    expect(body('case_rule_can_read').trim()).toBe('SELECT p_role IS NOT NULL');
    for (const r of CASE_ROLES) expect(canReadCase(r)).toBe(true);
    expect(canReadCase(null)).toBe(false);
  });

  it.each([
    ['case_rule_can_write', canWriteCase],
    ['case_rule_can_reassign', canReassignCase],
  ] as const)('%s', (name, fn) => {
    const allowed = ruleRoles(name);
    for (const r of CASE_ROLES)
      expect([r, fn(r)]).toEqual([r, allowed.includes(r)]);
    expect(fn(null)).toBe(false);
  });

  it('AUDITED_VIEWER_ROLES: view_case audits every role but agent', () => {
    expect(body('view_case')).toContain("ok.viewer_role <> 'agent'");
    expect(new Set(AUDITED_VIEWER_ROLES)).toEqual(
      new Set(CASE_ROLES.filter((r) => r !== 'agent'))
    );
  });

  it('CASE_REFUSALS are exactly the case HINTs 122-124 and 130 raise', () => {
    const sql = ['122_cases.sql', '123_case_tools.sql', '124_case_sla.sql']
      .map((f) =>
        readFileSync(join(process.cwd(), 'supabase/migrations', f), 'utf8')
      )
      .join('\n');
    const hints = [...sql.matchAll(/HINT = '([A-Z_]+)'/g)].map((m) => m[1]);
    // 130 also replaces 125's inbox (its own refusals) and 127's outcome
    // reason (BANK_DASHBOARD_REFUSALS); every other HINT it raises is a
    // case refusal.
    const sql130 = readFileSync(
      join(process.cwd(), 'supabase/migrations/130_case_leads.sql'),
      'utf8'
    );
    const elsewhere = new Set<string>([
      ...BANK_DASHBOARD_REFUSALS.filter((c) => c !== 'NOT_ALLOWED'),
      'FILTER_INVALID',
      'CURSOR_INVALID',
      'LIMIT_INVALID',
      'NOW_REQUIRED',
    ]);
    const hints130 = [...sql130.matchAll(/HINT = '([A-Z_]+)'/g)]
      .map((m) => m[1])
      .filter((h) => !elsewhere.has(h));
    // 134 adds the Compass lock and its setting's refusal; its other HINTs
    // are case_sync_from_submission's (the v1 API, not a case route).
    const ours134 = ['MANAGED_EXTERNALLY', 'SETTING_INVALID'];
    const sql134 = readFileSync(
      join(process.cwd(), 'supabase/migrations/134_compass_case_sync.sql'),
      'utf8'
    );
    for (const h of ours134) expect(sql134).toContain(`HINT = '${h}'`);
    // 151 adds the status map's own refusals; its other HINTs are reused.
    const ours151 = ['STATUS_FINAL', 'STAGE_NOT_ALLOWED'];
    const sql151 = readFileSync(
      join(process.cwd(), 'supabase/migrations/151_case_status_stage_map.sql'),
      'utf8'
    );
    for (const h of ours151) expect(sql151).toContain(`HINT = '${h}'`);
    // 186 adds the macros' own refusals; its other HINTs are reused.
    const ours186 = ['NAME_INVALID', 'MACRO_NOT_FOUND'];
    const sql186 = readFileSync(
      join(process.cwd(), 'supabase/migrations/186_case_macros.sql'),
      'utf8'
    );
    for (const h of ours186) expect(sql186).toContain(`HINT = '${h}'`);
    // 297 adds the document request's one refusal.
    const sql297 = readFileSync(
      join(process.cwd(), 'supabase/migrations/297_case_doc_request_once.sql'),
      'utf8'
    );
    const hints297 = [...sql297.matchAll(/HINT = '([A-Z_]+)'/g)].map(
      (m) => m[1]
    );
    expect(hints297).toEqual(['REQUESTED_RECENTLY']);
    // 309 adds the stage list's version check; its file-spec and wording
    // refusals belong to other layers (CASE_FILES_REFUSALS, the intake
    // templates routes).
    const ours309 = ['STAGES_CHANGED'];
    const sql309 = readFileSync(
      join(process.cwd(), 'supabase/migrations/309_case_config_versions.sql'),
      'utf8'
    );
    for (const h of [...ours309, 'SPEC_CHANGED', 'TEMPLATE_CHANGED'])
      expect(sql309).toContain(`HINT = '${h}'`);
    expect(new Set(CASE_REFUSALS)).toEqual(
      new Set([
        ...hints,
        ...hints130,
        ...ours134,
        ...ours151,
        ...ours186,
        ...hints297,
        ...ours309,
      ])
    );
  });
});

describe('isManagedExternally matches migration 134', () => {
  const SQL134 = readFileSync(
    join(process.cwd(), 'supabase/migrations/134_compass_case_sync.sql'),
    'utf8'
  );
  const LOCK =
    'c.group_id IS NOT NULL AND public.case_managed_externally(c.account_id)';

  it('locks exactly case_set_stage, case_set_details, case_outcome_reason_set and case_doc_set_status, on group_id', () => {
    const locked = [
      ...SQL134.matchAll(/CREATE OR REPLACE FUNCTION public\.([a-z_]+)\(/g),
    ]
      .filter((m) => {
        const open = SQL134.indexOf('$$', m.index);
        const close = SQL134.indexOf('$$', open + 2);
        return SQL134.slice(open, close).includes(LOCK);
      })
      .map((m) => m[1]);
    expect(locked.sort()).toEqual(
      [
        'case_doc_set_status',
        'case_outcome_reason_set',
        'case_set_details',
        'case_set_stage',
      ].sort()
    );
  });

  it("423's restated case_set_stage keeps the lock", () => {
    const sql423 = readFileSync(
      join(process.cwd(), 'supabase/migrations/423_case_funded_unfunded.sql'),
      'utf8'
    );
    const start = sql423.indexOf('FUNCTION public.case_set_stage(');
    expect(start).toBeGreaterThan(-1);
    const open = sql423.indexOf('$function$', start);
    const close = sql423.indexOf('$function$', open + 10);
    expect(sql423.slice(open, close)).toContain(LOCK);
  });

  it('is on only for a submitted case of an account with the setting on', () => {
    const on = { managedExternally: true };
    const off = { managedExternally: false };
    expect(isManagedExternally(on, { groupId: 'g' })).toBe(true);
    expect(isManagedExternally(on, { groupId: null })).toBe(false);
    expect(isManagedExternally(off, { groupId: 'g' })).toBe(false);
    expect(isManagedExternally(null, { groupId: 'g' })).toBe(false);
  });
});

describe('stage and outcome mirrors match migration 423', () => {
  const SQL423 = readFileSync(
    join(process.cwd(), 'supabase/migrations/423_case_funded_unfunded.sql'),
    'utf8'
  );
  const fn = (name: string): string => {
    const m = new RegExp(
      `FUNCTION public\\.${name}\\(p_stage text\\)[\\s\\S]*?\\$\\$([\\s\\S]*?)\\$\\$`
    ).exec(SQL423);
    if (!m) throw new Error(`${name} not in 423`);
    return m[1]!;
  };
  const list = (s: string): string[] =>
    [...s.matchAll(/'([A-Za-z ]+)'/g)].map((m) => m[1]!);
  const check = (name: string): string => {
    const m = new RegExp(`ADD CONSTRAINT ${name}\\s+CHECK ([\\s\\S]*?);`).exec(
      SQL423
    );
    if (!m) throw new Error(`${name} not in 423`);
    return m[1]!;
  };

  it('FINAL_STAGES are case_stage_is_final', () => {
    const m = /p_stage IN \(([^)]*)\)/.exec(fn('case_stage_is_final'));
    expect(list(m![1]!)).toEqual([...FINAL_STAGES]);
  });

  it('STAGE_OUTCOMES are the arms of case_outcome_for_stage', () => {
    const arms = Object.fromEntries(
      [
        ...fn('case_outcome_for_stage').matchAll(
          /WHEN '([^']+)'\s+THEN '([^']+)'/g
        ),
      ].map((m) => [m[1], m[2]])
    );
    expect(arms).toEqual(STAGE_OUTCOMES);
    expect([...OUTCOME_STAGES].sort()).toEqual(Object.keys(arms).sort());
  });

  it('the CHECKs agree: closed when final, outcomes valid', () => {
    const closed = /stage IN \(([^)]*)\)/.exec(
      check('cases_closed_when_final')
    );
    expect(list(closed![1]!)).toEqual([...FINAL_STAGES]);
    const valid = /outcome IN \(([^)]*)\)/.exec(check('cases_outcome_valid'));
    expect(new Set(list(valid![1]!))).toEqual(
      new Set(Object.values(STAGE_OUTCOMES))
    );
  });
});
