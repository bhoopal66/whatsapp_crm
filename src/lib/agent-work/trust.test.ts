import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { DEFAULT_TOOL_RISKS } from '@/lib/assist/registry';
import { CALL_ASSIST_TOOL_SPECS } from '@/lib/call-assist/tools';
import { CASE_ASSIST_TOOL_SPECS } from '@/lib/case-assist/tools';
import { CHAT_ASSIST_TOOL_SPECS } from '@/lib/chat-assist/tools';

import {
  DEFAULT_TRUST,
  NEVER_AUTO,
  RAISE_APPROVED_STATUSES,
  RAISE_DECIDED_STATUSES,
  RAISE_RULE,
  TRUST_LEVELS,
  canSetTrust,
  meetsRaiseRule,
} from './trust';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/428_agent_work.sql'),
  'utf8'
);

const quoted = (s: string) => [...s.matchAll(/'([^']*)'/g)].map((m) => m[1]);

const ENOUGH = { decided: 20, approved: 19 };

describe("428's numbers and lists", () => {
  it('NEVER_AUTO equals agent_tool_never_auto()', () => {
    const fn =
      /FUNCTION public\.agent_tool_never_auto\(\)[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/.exec(
        SQL
      );
    expect(fn, 'agent_tool_never_auto() not found in 428').not.toBeNull();
    expect([...NEVER_AUTO]).toEqual(quoted(fn![1]));
  });

  it('TRUST_LEVELS equals the level CHECK and the setter', () => {
    const check =
      /CONSTRAINT agent_tool_trust_level_check CHECK \(level IN \(([^)]*)\)\)/.exec(
        SQL
      );
    expect(check, 'agent_tool_trust_level_check not found').not.toBeNull();
    expect(quoted(check![1])).toEqual([...TRUST_LEVELS]);
    const setter = /p_level NOT IN \(([^)]*)\)/.exec(SQL);
    expect(setter, 'the setter level list not found').not.toBeNull();
    expect(quoted(setter![1])).toEqual([...TRUST_LEVELS]);
  });

  it("DEFAULT_TRUST is the missing row's level", () => {
    const fn =
      /FUNCTION public\.agent_tool_trust_level\([\s\S]*?t\.tool = p_tool\), '([a-z]+)'\)/.exec(
        SQL
      );
    expect(fn, 'agent_tool_trust_level() default not found').not.toBeNull();
    expect(fn![1]).toBe(DEFAULT_TRUST);
  });

  it('RAISE_RULE equals agent_trust_raise_rule()', () => {
    const fn =
      /FUNCTION public\.agent_trust_raise_rule\([\s\S]*?AS \$\$ SELECT (\d+), ([\d.]+)::numeric, interval '(\d+) days' \$\$/.exec(
        SQL
      );
    expect(fn, 'agent_trust_raise_rule() not found in 428').not.toBeNull();
    expect({
      minDecided: Number(fn![1]),
      minApprovedRatio: Number(fn![2]),
      windowDays: Number(fn![3]),
    }).toEqual(RAISE_RULE);
  });
});

describe("agent_tool_trust_set's counted statuses", () => {
  // The two FILTERs of 428's agent_tool_trust_set, in order: decided,
  // then approved.
  const filters = () => {
    const fn = /FUNCTION public\.agent_tool_trust_set\([\s\S]*?END \$\$;/.exec(
      SQL
    );
    expect(fn, 'agent_tool_trust_set() not found in 428').not.toBeNull();
    const lists = [
      ...fn![0].matchAll(/FILTER \(WHERE p\.status IN \(([^)]*)\)\)/g),
    ].map((m) => quoted(m[1]));
    expect(lists).toHaveLength(2);
    return { decided: lists[0], approved: lists[1] };
  };

  it('RAISE_DECIDED_STATUSES and RAISE_APPROVED_STATUSES equal its FILTERs', () => {
    const { decided, approved } = filters();
    expect([...decided].sort()).toEqual([...RAISE_DECIDED_STATUSES].sort());
    expect([...approved].sort()).toEqual([...RAISE_APPROVED_STATUSES].sort());
  });

  it('counts only settled outcomes: rejected not approved, a run approved', () => {
    expect([...RAISE_DECIDED_STATUSES].sort()).toEqual([
      'executed',
      'failed',
      'rejected',
    ]);
    expect([...RAISE_APPROVED_STATUSES].sort()).toEqual(['executed', 'failed']);
    for (const s of ['approved', 'running', 'expired', 'proposed'])
      expect(RAISE_DECIDED_STATUSES as readonly string[]).not.toContain(s);
  });
});

describe('NEVER_AUTO', () => {
  it("holds every DANGEROUS tool of the assistants' registries", () => {
    const dangerous = Object.entries({
      ...DEFAULT_TOOL_RISKS,
      ...Object.fromEntries(
        Object.entries({
          ...CHAT_ASSIST_TOOL_SPECS,
          ...CASE_ASSIST_TOOL_SPECS,
          ...CALL_ASSIST_TOOL_SPECS,
        }).map(([k, v]) => [k, v.risk])
      ),
    })
      .filter(([, risk]) => risk === 'DANGEROUS')
      .map(([k]) => k);
    expect(dangerous.length).toBeGreaterThan(0);
    for (const t of dangerous) expect(NEVER_AUTO).toContain(t);
  });

  it('holds the tools that send', () => {
    expect(NEVER_AUTO).toContain('send_message');
    expect(NEVER_AUTO).toContain('bulk_send');
  });

  it('is sorted and has no duplicates', () => {
    expect([...NEVER_AUTO]).toEqual([...new Set(NEVER_AUTO)].sort());
  });
});

describe('canSetTrust', () => {
  it('lets an owner or admin lower a tool with no record', () => {
    for (const role of ['owner', 'admin'] as const)
      for (const to of ['ask', 'suggest'] as const)
        expect(
          canSetTrust(role, 'case_move_stage', to, { decided: 0, approved: 0 })
        ).toEqual({ ok: true });
  });

  it('lets a never-auto tool be lowered', () => {
    expect(
      canSetTrust('admin', 'send_message', 'suggest', {
        decided: 0,
        approved: 0,
      })
    ).toEqual({ ok: true });
  });

  it('refuses every role below admin, whatever the level', () => {
    for (const role of [
      'team_leader',
      'agent',
      'viewer',
      'bank_guest',
    ] as const)
      for (const to of TRUST_LEVELS)
        expect(canSetTrust(role, 'case_move_stage', to, ENOUGH)).toEqual({
          ok: false,
          code: 'AGENT_TRUST_ROLE',
        });
  });

  it('refuses a malformed tool name or level first', () => {
    expect(canSetTrust('agent', 'Bad Tool', 'ask', ENOUGH)).toEqual({
      ok: false,
      code: 'AGENT_TRUST_INVALID',
    });
    expect(
      canSetTrust('owner', 'case_move_stage', 'always' as never, ENOUGH)
    ).toEqual({ ok: false, code: 'AGENT_TRUST_INVALID' });
  });

  it("refuses 'auto' for a never-auto tool even with a perfect record", () => {
    for (const tool of NEVER_AUTO)
      expect(
        canSetTrust('owner', tool, 'auto', { decided: 500, approved: 500 })
      ).toEqual({ ok: false, code: 'AGENT_TRUST_NEVER_AUTO' });
  });

  it("takes 'auto' at exactly 20 decided and 95% approved", () => {
    expect(canSetTrust('admin', 'case_move_stage', 'auto', ENOUGH)).toEqual({
      ok: true,
    });
    expect(
      canSetTrust('owner', 'case_add_note', 'auto', {
        decided: 60,
        approved: 57,
      })
    ).toEqual({ ok: true });
  });

  it("refuses 'auto' below the track record", () => {
    for (const record of [
      { decided: 0, approved: 0 },
      { decided: 19, approved: 19 },
      { decided: 21, approved: 19 },
      { decided: 100, approved: 94 },
    ])
      expect(canSetTrust('admin', 'case_move_stage', 'auto', record)).toEqual({
        ok: false,
        code: 'AGENT_TRUST_TRACK_RECORD',
      });
  });

  it('meetsRaiseRule never divides its way through an empty record', () => {
    expect(meetsRaiseRule({ decided: 0, approved: 0 })).toBe(false);
  });
});
