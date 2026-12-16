import { describe, expect, it } from 'vitest';

import {
  DEFAULT_STUCK_DAYS,
  coordinatorColumns,
  hasAmounts,
  parseStuckDays,
  parseSubmissionReport,
  trendChange,
  type WeekRow,
} from './submissions';

describe('parseStuckDays', () => {
  it('defaults when absent and keeps 1..365', () => {
    expect(parseStuckDays(null)).toBe(DEFAULT_STUCK_DAYS);
    expect(parseStuckDays('')).toBe(DEFAULT_STUCK_DAYS);
    expect(parseStuckDays('1')).toBe(1);
    expect(parseStuckDays('365')).toBe(365);
  });

  it('refuses anything else', () => {
    for (const v of ['0', '366', '1000', '7.5', '-3', 'abc', ' 7'])
      expect(parseStuckDays(v)).toBeNull();
  });
});

describe('coordinatorColumns', () => {
  it('leaves the reminders out until they exist', () => {
    const without = coordinatorColumns({ remindersInstalled: false });
    expect(without).toEqual([
      'open',
      'toSubmit',
      'stuck',
      'oldest',
      'approved',
      'avgOpenDays',
    ]);
    expect(coordinatorColumns({ remindersInstalled: true })).toEqual([
      ...without,
      'waiting',
      'answered',
    ]);
  });
});

describe('hasAmounts', () => {
  it('is false while the tracker sends none', () => {
    const of = (open_amount: unknown) =>
      hasAmounts(parseSubmissionReport({ totals: { open_amount } }));
    expect(of('0.00')).toBe(false);
    expect(of(undefined)).toBe(false);
    expect(of('1500.00')).toBe(true);
  });
});

describe('parseSubmissionReport', () => {
  it('turns garbage into a safe empty report', () => {
    for (const raw of [null, 'x', 42, [], { totals: 'no' }]) {
      const r = parseSubmissionReport(raw);
      expect(r.totals.open).toBe(0);
      expect(r.totals.avgSubmitDays).toBeNull();
      expect(r.totals.openAmount).toBe('0.00');
      expect(r.statuses).toEqual([]);
      expect(r.stuck).toEqual([]);
      expect(r.replies).toEqual([]);
      expect(r.remindersInstalled).toBe(false);
      expect(r.stuckDays).toBe(DEFAULT_STUCK_DAYS);
    }
  });

  it('maps the SQL keys and drops malformed rows', () => {
    const r = parseSubmissionReport({
      generated_at: '2026-12-16T10:00:00Z',
      stuck_days: 14,
      reminders_installed: true,
      totals: {
        open: 4,
        to_submit: 1,
        stuck: 1,
        open_amount: '1500.00',
        approved: 2,
        avg_submit_days: 4,
        median_submit_days: '4.0',
        submit_measured: 1,
        avg_open_days: 7.5,
        median_open_days: 7.5,
        avg_to_submit_days: null,
        to_submit_measured: -2,
      },
      statuses: [
        {
          status: 'To Submit',
          from_stage: false,
          cases: 1,
          stuck: 1,
          avg_days: 10,
          max_days: 10,
          amount: '1000.00',
        },
        'junk',
      ],
      stuck: [
        {
          case_id: 'k1',
          ref_number: 'SUB-26-00001',
          status: 'To Submit',
          days: 10.2,
          coordinator: 'Amal',
          amount: '1000.00',
          reminder: {
            purpose: 'not_submitted',
            question: 'Why?',
            answer: 'Salary letter',
            asked_at: 'a',
            answered_at: 'b',
          },
        },
        { ref_number: 'no id' },
      ],
      replies: [
        { case_id: 'k1', purpose: 'not_submitted', question: 'Why?' },
        { case_id: 'k2', purpose: 'bank_feedback' },
      ],
      coordinators: [{ user_id: null, open: 2 }],
      weeks: [{ week: '2026-12-07', approved: 2 }, { approved: 1 }],
    });
    expect(r.stuckDays).toBe(14);
    expect(r.remindersInstalled).toBe(true);
    expect(r.totals).toMatchObject({
      open: 4,
      medianSubmitDays: 4,
      avgToSubmitDays: null,
      toSubmitMeasured: 0,
    });
    expect(r.statuses).toHaveLength(1);
    expect(r.stuck).toHaveLength(1);
    expect(r.stuck[0].reminder).toMatchObject({ answer: 'Salary letter' });
    expect(r.stuck[0].coordinatorId).toBeNull();
    expect(r.replies.map((x) => x.caseId)).toEqual(['k1']);
    expect(r.coordinators[0]).toMatchObject({ userId: null, open: 2 });
    expect(r.weeks).toEqual([
      {
        week: '2026-12-07',
        approved: 2,
        avgSubmitDays: null,
        avgOpenDays: null,
      },
    ]);
  });
});

describe('trendChange', () => {
  const w = (approved: number, days: number | null): WeekRow => ({
    week: 'x',
    approved,
    avgSubmitDays: days,
    avgOpenDays: days,
  });

  it('compares the later weeks with the earlier ones, weighted by approvals', () => {
    // First half: (10*1 + 20*3) / 4 = 17.5; second half: 8.
    expect(
      trendChange([w(1, 10), w(3, 20), w(2, 8), w(2, 8)], (x) => x.avgOpenDays)
    ).toBe(-9.5);
  });

  it('is 0, never -0, for a change that rounds to nothing', () => {
    const change = trendChange([w(1, 5), w(1, 4.97)], (x) => x.avgOpenDays);
    expect(Object.is(change, 0)).toBe(true);
  });

  it('is null with fewer than two measured weeks', () => {
    expect(trendChange([w(1, 10)], (x) => x.avgOpenDays)).toBeNull();
    expect(
      trendChange([w(1, 10), w(0, 5), w(2, null)], (x) => x.avgOpenDays)
    ).toBeNull();
  });
});
