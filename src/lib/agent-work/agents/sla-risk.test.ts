import { describe, expect, it } from 'vitest';

import { actionHash } from '@/lib/assist/canonical';

import { SLA_RISK_SHARE } from './keys';
import { atRisk, planSlaRisk, type SlaRiskInput } from './sla-risk';

const A = '11111111-1111-4111-8111-111111111111';
const K1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const K2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

// A 100-hour budget: at risk under 25 hours left.
const START = '2026-12-10T00:00:00.000Z';
const DUE = '2026-12-14T04:00:00.000Z';
const NOW = new Date('2026-12-13T08:00:00.000Z'); // 20 hours left

const timer = (over: Partial<SlaRiskInput['timers'][number]> = {}) => ({
  case_id: K1,
  timer: 'customer_reply',
  started_at: START,
  due_at: DUE,
  ...over,
});

const base = (over: Partial<SlaRiskInput> = {}): SlaRiskInput => ({
  accountId: A,
  cases: [
    { id: K1, account_id: A, closed_at: null },
    { id: K2, account_id: A, closed_at: null },
  ],
  withdrawals: [],
  proposals: [],
  timers: [timer()],
  openTasks: [],
  now: NOW,
  ...over,
});

const TITLE = 'Act before the SLA is missed: customer reply';

describe('atRisk', () => {
  it(`is true with time left under ${SLA_RISK_SHARE * 100}% of the budget, and only then`, () => {
    const at = (iso: string) => atRisk(timer(), new Date(iso));
    expect(at('2026-12-13T02:00:00Z')).toBe(false); // 26 h left
    expect(at('2026-12-13T03:00:00Z')).toBe(false); // exactly 25 h
    expect(at('2026-12-13T03:00:01Z')).toBe(true);
    expect(at('2026-12-14T03:59:59Z')).toBe(true);
    expect(at('2026-12-14T04:00:00Z')).toBe(false); // out: not "before"
    expect(at('2026-12-15T00:00:00Z')).toBe(false);
  });

  it('is false for a timer with no budget or a bad time', () => {
    expect(atRisk(timer({ due_at: START }), NOW)).toBe(false);
    expect(atRisk(timer({ due_at: 'nope' }), NOW)).toBe(false);
  });
});

describe('planSlaRisk', () => {
  it('proposes one task due when the timer is, with a fixed reason', () => {
    const args = { caseId: K1, title: TITLE, dueAt: DUE };
    expect(planSlaRisk(base())).toEqual([
      {
        agent: 'sla_risk',
        caseId: K1,
        tool: 'case_task_create',
        args,
        hash: actionHash('case_task_create', args),
        reason: `The customer reply SLA timer has less than 25% of its time left; it is due at ${DUE}.`,
      },
    ]);
  });

  it('skips a timer not yet at risk and an unknown timer', () => {
    expect(
      planSlaRisk(
        base({ timers: [timer({ started_at: '2026-12-13T00:00:00Z' })] })
      )
    ).toEqual([]);
    expect(planSlaRisk(base({ timers: [timer({ timer: 'other' })] }))).toEqual(
      []
    );
  });

  it('skips a case with an unfinished task of that title', () => {
    expect(
      planSlaRisk(base({ openTasks: [{ case_id: K1, title: TITLE }] }))
    ).toEqual([]);
  });

  it('never touches a closed case or one with a live withdrawal', () => {
    expect(
      planSlaRisk(
        base({
          cases: [{ id: K1, account_id: A, closed_at: NOW.toISOString() }],
        })
      )
    ).toEqual([]);
    expect(
      planSlaRisk(base({ withdrawals: [{ case_id: K1, state: 'feedback' }] }))
    ).toEqual([]);
  });

  it('proposes once per timer per breach window', () => {
    const hash = actionHash('case_task_create', {
      caseId: K1,
      title: TITLE,
      dueAt: DUE,
    });
    const proposed = (status: string, created_at: string) => ({
      case_id: K1,
      agent: 'sla_risk',
      action_hash: hash,
      status,
      created_at,
    });
    // Rejected in this window: not again.
    expect(
      planSlaRisk(
        base({ proposals: [proposed('rejected', '2026-12-13T07:00:00Z')] })
      )
    ).toEqual([]);
    // Still open: not again.
    expect(
      planSlaRisk(
        base({ proposals: [proposed('proposed', '2026-12-13T07:00:00Z')] })
      )
    ).toEqual([]);
    // The timer was reset: a new window, a new due time, a new action.
    const reset = timer({
      started_at: '2026-12-13T07:30:00.000Z',
      due_at: '2026-12-13T09:00:00.000Z',
    });
    const out = planSlaRisk(
      base({
        timers: [reset],
        proposals: [proposed('rejected', '2026-12-13T07:00:00Z')],
        now: new Date('2026-12-13T08:45:00Z'),
      })
    );
    expect(out.map((p) => p.args.dueAt)).toEqual(['2026-12-13T09:00:00.000Z']);
  });

  it('plans each at-risk timer of a case, soonest due first', () => {
    const out = planSlaRisk(
      base({
        timers: [
          timer({ case_id: K2, timer: 'bank_response' }),
          timer({
            timer: 'document_chase',
            due_at: '2026-12-14T00:00:00.000Z',
          }),
        ],
      })
    );
    expect(out.map((p) => [p.caseId, p.args.title])).toEqual([
      [K1, 'Act before the SLA is missed: document chase'],
      [K2, 'Act before the SLA is missed: bank response'],
    ]);
  });
});
