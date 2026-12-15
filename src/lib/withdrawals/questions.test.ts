import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ASKED_ROLES,
  BANK_EVERY_DAYS_DEFAULT,
  DEFAULT_BANK_STATUSES,
  DEFAULT_SUBMIT_STATUSES,
  questionLabel,
  reminderQuestions,
  statusKey,
  dailyQuestions,
  digestMessage,
  feedbackQuestions,
  parseModelQuestions,
  QUESTION_LIST_MAX,
  QUESTION_PURPOSES,
  questionsMessage,
  REFUSAL_CODES,
  WITHDRAWAL_STATES,
  type DueCase,
  type ReminderCase,
} from './questions';
import { MAX_NOTIFY_ATTEMPTS } from './run';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/429_case_withdrawal_agents.sql'),
  'utf8'
);

const SQL_438 = readFileSync(
  join(process.cwd(), 'supabase/migrations/438_case_coordinator_reminders.sql'),
  'utf8'
);

function checkList(column: string): string[] {
  const m = SQL.match(new RegExp(`CHECK \\(${column} IN \\(([^)]*)\\)`));
  if (!m) throw new Error(`no CHECK for ${column}`);
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
}

describe('429 mirrors', () => {
  it('states, purposes and roles equal the CHECKs', () => {
    expect(checkList('state')).toEqual([...WITHDRAWAL_STATES]);
    // 429's list, which 438 restates with its two reminder purposes.
    const in438 = SQL_438.match(/CHECK \(purpose IN \(([^)]*)\)/);
    if (!in438) throw new Error('438 restates no purpose CHECK');
    const list438 = [...in438[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
    expect(list438).toEqual([...QUESTION_PURPOSES]);
    expect(list438.slice(0, checkList('purpose').length)).toEqual(
      checkList('purpose')
    );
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

describe('429 notification and follow-up rules', () => {
  const fn = (name: string) => {
    const at = SQL.indexOf(`FUNCTION public.${name}(`);
    if (at < 0) throw new Error(`no ${name}`);
    return SQL.slice(at, SQL.indexOf('$$;', at));
  };

  it('the claim takes only the last 24 hours and stops after 5 failed sends', () => {
    const claim = fn('case_questions_claim_notify');
    expect(claim).toContain("q.created_at > now() - interval '24 hours'");
    expect(claim).toContain('q.notify_attempts < 5');
  });

  it('MAX_NOTIFY_ATTEMPTS is the limit the claim uses', () => {
    const m = fn('case_questions_claim_notify').match(
      /notify_attempts < (\d+)/
    );
    if (!m) throw new Error('no attempt limit in the claim');
    expect(MAX_NOTIFY_ATTEMPTS).toBe(Number(m[1]));
  });

  it('a failed send is given back and counted', () => {
    const back = fn('case_questions_notify_failed');
    expect(back).toMatch(
      /SET notified_at = NULL, notify_attempts = q\.notify_attempts \+ 1/
    );
    expect(back).toContain('q.account_id = p_account');
  });

  it('a person with an open daily question on the case is not asked again', () => {
    const rec = fn('case_followup_record');
    expect(rec).toContain('pg_advisory_xact_lock');
    expect(rec).toMatch(
      /NOT \(e->>'purpose' IN \('daily_followup', 'no_contact'\) AND EXISTS/
    );
  });

  it('settings refuse a personal, Meta or foreign number and a non-member', () => {
    const set = fn('case_followup_settings_set');
    expect(set).toContain('NOT coalesce(w.is_personal, false)');
    expect(set).toContain("w.provider <> 'meta'");
    expect(set).toContain('w.account_id = p_account');
    expect(set).toContain("cwa_refuse('CHANNEL_NOT_USABLE'");
    expect(set).toContain("cwa_refuse('DIGEST_NOT_MEMBER'");
  });
});

describe('questionsMessage', () => {
  it('lists at most QUESTION_LIST_MAX cases, then how many more', () => {
    const labels = Array.from({ length: 13 }, (_, i) => `case S-${i}`);
    const text = questionsMessage({ firstName: 'Ali', labels, link: 'L' });
    expect(text).toContain('Hi Ali, 13 questions wait');
    expect(text).toContain(`case S-${QUESTION_LIST_MAX - 1}`);
    expect(text).not.toContain(`case S-${QUESTION_LIST_MAX}\n`);
    expect(text).toContain('...and 3 more');
    expect(text).toContain('Case questions screen: L');
  });
});

describe('438 coordinator reminders', () => {
  const arrayDefault = (column: string): string[] => {
    const m = SQL_438.match(
      new RegExp(
        `${column} text\\[\\] NOT NULL\\s+DEFAULT ARRAY\\[([^\\]]*)\\]`
      )
    );
    if (!m) throw new Error(`no default for ${column}`);
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  };

  it("the default lists and interval equal 438's column defaults", () => {
    expect(arrayDefault('submit_statuses')).toEqual([
      ...DEFAULT_SUBMIT_STATUSES,
    ]);
    expect(arrayDefault('bank_statuses')).toEqual([...DEFAULT_BANK_STATUSES]);
    const every = SQL_438.match(
      /bank_every_days integer NOT NULL DEFAULT (\d+)/
    );
    expect(Number(every?.[1])).toBe(BANK_EVERY_DAYS_DEFAULT);
  });

  it("the defaults are already keys (151's case_status_key)", () => {
    for (const s of [...DEFAULT_SUBMIT_STATUSES, ...DEFAULT_BANK_STATUSES])
      expect(statusKey(s)).toBe(s);
    expect(statusKey('  not_submitted ')).toBe('NOT SUBMITTED');
    expect(statusKey('Bank   Fulfillment')).toBe('BANK FULFILLMENT');
  });

  const waiting: ReminderCase = {
    caseId: 'c1',
    kind: 'not_submitted',
    coordinatorId: 'co1',
    submissionRef: 'S-9',
    bankCode: 'NBF',
    submissionStatus: 'Not Submitted',
    days: 4,
  };

  it('asks the coordinator why the case is not submitted', () => {
    const qs = reminderQuestions(waiting);
    expect(qs).toHaveLength(1);
    expect(qs[0]).toMatchObject({
      purpose: 'not_submitted',
      role: 'coordinator',
      user: 'co1',
    });
    expect(qs[0].question).toContain('case S-9 (NBF)');
    expect(qs[0].question).toContain('"Not Submitted", for 4 days');
    expect(qs[0].question).toContain('Why is it not submitted');
  });

  it('in bank fulfilment asks for the bank discussion and feedback', () => {
    const qs = reminderQuestions({
      ...waiting,
      kind: 'bank_feedback',
      submissionStatus: 'Bank Fulfillment',
      days: 1,
    });
    expect(qs[0].purpose).toBe('bank_feedback');
    expect(qs[0].question).toContain('for 1 day)');
    expect(qs[0].question).toContain('discussed it with the bank');
    expect(qs[0].question).toContain("bank's feedback");
  });

  it('asks nobody when the case names no coordinator', () => {
    expect(reminderQuestions({ ...waiting, coordinatorId: null })).toEqual([]);
  });

  it("every question fits 429's 5-1000 characters", () => {
    const q = reminderQuestions({
      ...waiting,
      submissionRef: 'S'.repeat(128),
      submissionStatus: 'x'.repeat(64),
      days: 0,
    })[0].question;
    expect(q.length).toBeLessThanOrEqual(1000);
    expect(q).toContain('since today');
  });

  it('the WhatsApp label names the reminder', () => {
    expect(questionLabel('S-9', 'not_submitted')).toBe(
      'case S-9: not submitted yet'
    );
    expect(questionLabel('S-9', 'bank_feedback')).toBe(
      'case S-9: bank feedback'
    );
  });

  it('the digest lists the reminders, with no coordinator flagged', () => {
    const text = digestMessage(
      '2026-12-15',
      [],
      [
        { label: 'case A', kind: 'not_submitted', days: 2, asked: true },
        { label: 'case B', kind: 'bank_feedback', days: 6, asked: false },
      ]
    );
    expect(text).not.toContain('Nothing to chase');
    expect(text).toContain('Not submitted yet, coordinator asked why (1)');
    expect(text).toContain('- case A: 2 days');
    expect(text).toContain('bank feedback (1)');
    expect(text).toContain('- case B: 6 days, no coordinator named');
  });
});
