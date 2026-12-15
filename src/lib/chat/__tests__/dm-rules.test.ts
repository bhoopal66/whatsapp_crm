import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  canonicalPair,
  DM_CLASSES,
  DM_PAIRS,
  DM_SCOPES,
  openMatrix,
  pairKey,
  RECOMMENDED_DM_RULES,
  rowsToSave,
  rulesFromRows,
  sameRules,
  scopeOf,
  withScope,
} from '../dm-rules';

const migration = (file: string) =>
  readFileSync(join(process.cwd(), 'supabase/migrations', file), 'utf8');
const SQL_143 = migration('143_chat_dm_rules.sql');
const SQL_435 = migration('435_chat_dm_hr_and_leaders.sql');

/** The quoted values of every list `pattern` captures, sorted. */
function lists(sql: string, pattern: RegExp): string[][] {
  const found = [...sql.matchAll(pattern)].map((m) =>
    [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort()
  );
  if (found.length === 0) throw new Error(`nothing matches ${pattern}`);
  return found;
}

describe('dm rules mirror migrations 143 and 435', () => {
  it('has the CHECK constraint lists for classes and scopes', () => {
    const classes = [...DM_CLASSES].sort();
    expect(lists(SQL_435, /CHECK \(class_[ab] IN \(([^)]*)\)/g)).toEqual([
      classes,
      classes,
    ]);
    expect(lists(SQL_143, /CHECK \(scope IN \(([^)]*)\)/g)).toEqual([
      [...DM_SCOPES].sort(),
    ]);
  });

  // A workspace that keeps its agents apart got the rest of the rules once;
  // the live one had none for viewers and for leaders among themselves.
  it('435 completes the recommended rules', () => {
    const from = SQL_435.indexOf('CROSS JOIN (VALUES');
    const added = SQL_435.slice(from, SQL_435.indexOf(') AS n(', from));
    const rows = [...added.matchAll(/'(\w+)',\s*'(\w+)',\s*'(\w+)'/g)].map(
      ([, class_a, class_b, scope]) => ({ class_a, class_b, scope })
    );
    const all = [
      { class_a: 'agent', class_b: 'agent', scope: 'none' },
      ...rows,
    ];
    const byPair = (r: { class_a: string; class_b: string }) =>
      `${r.class_a}/${r.class_b}`;
    const sorted = <T extends { class_a: string; class_b: string }>(x: T[]) =>
      [...x].sort((a, b) => byPair(a).localeCompare(byPair(b)));
    expect(sorted(all)).toEqual(sorted(rowsToSave(RECOMMENDED_DM_RULES)));
  });

  it('may save every class and scope (chat_set_dm_rules)', () => {
    const classes = [...DM_CLASSES].sort();
    expect(lists(SQL_435, /e->>'class_[ab]' NOT IN \(([^)]*)\)/g)).toEqual([
      classes,
      classes,
    ]);
    expect(lists(SQL_435, /e->>'scope' NOT IN \(([^)]*)\)/g)).toEqual([
      [...DM_SCOPES].sort(),
    ]);
  });

  it('orders a pair as the canonical CHECK does (class_a <= class_b)', () => {
    for (const [a, b] of DM_PAIRS) {
      const [x, y] = canonicalPair(b, a);
      expect(x <= y).toBe(true);
    }
    expect(canonicalPair('team_leader', 'agent')).toEqual([
      'agent',
      'team_leader',
    ]);
  });
});

describe('dm rules matrix', () => {
  it('has one key per unordered pair', () => {
    expect(DM_PAIRS).toHaveLength(21);
    expect(pairKey('agent', 'admin')).toBe(pairKey('admin', 'agent'));
    expect(new Set(DM_PAIRS.map(([a, b]) => pairKey(a, b))).size).toBe(21);
  });

  it('reads absent pairs as all and ignores bad rows', () => {
    const m = rulesFromRows([
      { class_a: 'agent', class_b: 'agent', scope: 'none' },
      { class_a: 'agent', class_b: 'team_leader', scope: 'team' },
      { class_a: 'owner', class_b: 'agent', scope: 'none' },
      { class_a: 'admin', class_b: 'agent', scope: 'sometimes' },
    ]);
    expect(scopeOf(m, 'agent', 'agent')).toBe('none');
    expect(scopeOf(m, 'team_leader', 'agent')).toBe('team');
    expect(scopeOf(m, 'agent', 'admin')).toBe('all');
    expect(sameRules(rulesFromRows(null), openMatrix())).toBe(true);
  });

  it('changes both directions of a pair at once', () => {
    const m = withScope(openMatrix(), 'agent', 'team_leader', 'none');
    expect(scopeOf(m, 'team_leader', 'agent')).toBe('none');
    expect(scopeOf(m, 'agent', 'team_leader')).toBe('none');
  });

  it('saves only restricting pairs, in canonical order, and round-trips', () => {
    expect(rowsToSave(openMatrix())).toEqual([]);
    const m = withScope(
      withScope(openMatrix(), 'viewer', 'agent', 'none'),
      'team_leader',
      'agent',
      'team'
    );
    const rows = rowsToSave(m);
    expect(rows).toEqual([
      { class_a: 'agent', class_b: 'team_leader', scope: 'team' },
      { class_a: 'agent', class_b: 'viewer', scope: 'none' },
    ]);
    expect(sameRules(rulesFromRows(rows), m)).toBe(true);
  });

  it('recommends: upwards for agents and leaders, everyone for HR and admins', () => {
    const r = RECOMMENDED_DM_RULES;
    expect(scopeOf(r, 'agent', 'agent')).toBe('none');
    expect(scopeOf(r, 'viewer', 'viewer')).toBe('none');
    expect(scopeOf(r, 'agent', 'viewer')).toBe('none');
    expect(scopeOf(r, 'agent', 'team_leader')).toBe('team');
    expect(scopeOf(r, 'viewer', 'team_leader')).toBe('team');
    expect(scopeOf(r, 'agent', 'admin')).toBe('all');
    expect(scopeOf(r, 'agent', 'coordinator')).toBe('all');
    expect(scopeOf(r, 'team_leader', 'team_leader')).toBe('team');
    expect(scopeOf(r, 'team_leader', 'admin')).toBe('all');
    for (const to of DM_CLASSES) {
      expect(scopeOf(r, 'hr', to), to).toBe('all');
      expect(scopeOf(r, 'admin', to), to).toBe('all');
    }
    expect(rowsToSave(r)).toHaveLength(6);
  });
});
