import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ASKED_ROLES,
  dailyQuestions,
  digestMessage,
  feedbackQuestions,
  parseModelQuestions,
  QUESTION_PURPOSES,
  REFUSAL_CODES,
  WITHDRAWAL_STATES,
  type DueCase,
} from './questions';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/427_case_withdrawal_agents.sql'),
  'utf8'
);

function checkList(column: string): string[] {
  const m = SQL.match(new RegExp(`CHECK \\(${column} IN \\(([^)]*)\\)`));
  if (!m) throw new Error(`no CHECK for ${column}`);
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
}

describe('427 mirrors', () => {
  it('states, purposes and roles equal the CHECKs', () => {
    expect(checkList('state')).toEqual([...WITHDRAWAL_STATES]);
    expect(checkList('purpose')).toEqual([...QUESTION_PURPOSES]);
    expect(checkList('asked_role')).toEqual([...ASKED_ROLES]);
  });

  it('every refusal hint the SQL raises is a known code', () => {
    const raised = new Set([
      ...[...SQL.matchAll(/cwa_refuse\('([A-Z_]+)'/g)].map((m) => m[1]),
      ...[...SQL.matchAll(/HINT = '([A-Z_]+)'/g)].map((m) => m[1]),
    ]);
    raised.delete('%'); // the helper's own HINT = p_code
    for (const code of raised)
      expect(REFUSAL_CODES as readonly string[]).toContain(code);
  });
});

describe('parseModelQuestions', () => {
  it('reads up to three questions', () => {
    expect(
      parseModelQuestions(
        'Sure: {"questions": ["Why now?", "Did you call him?", "Is he in Dubai?", "Fourth one?"]}'
      )
    ).toEqual(['Why now?', 'Did you call him?', 'Is he in Dubai?']);
  });
  it('refuses anything else', () => {
    expect(parseModelQuestions('no json')).toBeNull();
    expect(parseModelQuestions('{"questions": []}')).toBeNull();
    expect(parseModelQuestions('{"questions": ["ok?", 3]}')).toBeNull();
    expect(
      parseModelQuestions(`{"questions": ["${'x'.repeat(301)}"]}`)
    ).toBeNull();
  });
});

const due: DueCase = {
  caseId: 'c1',
  agentId: 'a1',
  leaderId: 'l1',
  submissionRef: 'S-9',
  bankCode: 'NBF',
  idleDays: 9,
  returningToday: false,
};

describe('dailyQuestions', () => {
  it('asks the RO and leader, and the RO why when nobody contacted the customer', () => {
    const qs = dailyQuestions(due, { kind: 'none', at: null });
    expect(qs.map((q) => [q.purpose, q.role])).toEqual([
      ['daily_followup', 'agent'],
      ['daily_followup', 'team_lead'],
      ['no_contact', 'agent'],
    ]);
  });
  it('sends the leader to the recording when a call was made', () => {
    const qs = dailyQuestions(due, {
      kind: 'call',
      at: '2026-12-10T09:00:00Z',
    });
    expect(qs).toHaveLength(2);
    expect(qs[1].question).toContain('recording');
    expect(qs[1].question).toContain('2026-12-10');
  });
  it('on the return day asks only about the return', () => {
    const qs = dailyQuestions(
      { ...due, returningToday: true },
      { kind: 'none', at: null }
    );
    expect(qs.every((q) => q.purpose === 'abroad_return')).toBe(true);
    expect(qs).toHaveLength(2);
  });
  it('without a team leader asks the RO only', () => {
    expect(
      dailyQuestions({ ...due, leaderId: null }, { kind: 'chat', at: null })
    ).toHaveLength(1);
    expect(
      feedbackQuestions({ agentId: 'a', leaderId: null }).every(
        (q) => q.role === 'agent'
      )
    ).toBe(true);
  });
});

describe('digestMessage', () => {
  it('counts and caps the list', () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      label: `case ${i}`,
      idleDays: 8,
      contact: (i % 2 ? 'none' : 'call') as 'none' | 'call',
      returningToday: false,
    }));
    const text = digestMessage('2026-12-13', rows);
    expect(text).toContain('30 stalled case(s), 15 with no contact');
    expect(text).toContain('and 5 more');
    expect(digestMessage('2026-12-13', [])).toContain('Nothing to chase');
  });
});
