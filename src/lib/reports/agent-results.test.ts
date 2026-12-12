import { describe, expect, it } from 'vitest';

import {
  agentResultsColumns,
  agentResultsCsvRows,
  approvalRate,
  flagBusyNoResults,
  parseAgentResultsReport,
  type AgentResultsRow,
  noOutcomes,
} from './agent-results';

const row = (
  userId: string,
  over: Partial<AgentResultsRow> = {}
): AgentResultsRow => ({
  userId,
  name: userId,
  role: 'agent',
  submitted: 0,
  approved: 0,
  declined: 0,
  unfunded: 0,
  approvedAmount: '0.00',
  expectedCommission: null,
  messagesSent: null,
  callsMade: null,
  ...over,
});

describe('parseAgentResultsReport', () => {
  it('reads rows and totals in order', () => {
    const r = parseAgentResultsReport({
      rows: [
        {
          user_id: 'u1',
          name: 'Amal',
          role: 'agent',
          submitted: 3,
          approved: 2,
          declined: 1,
          unfunded: 4,
          approved_amount: '1234.50',
          expected_commission: '12.34',
          messages_sent: 40,
          calls_made: 5,
        },
      ],
      totals: { submitted: 3, approved: 2, approved_amount: '1234.50' },
    });
    expect(r.rows).toEqual([
      {
        userId: 'u1',
        name: 'Amal',
        role: 'agent',
        submitted: 3,
        approved: 2,
        declined: 1,
        unfunded: 4,
        approvedAmount: '1234.50',
        expectedCommission: '12.34',
        messagesSent: 40,
        callsMade: 5,
      },
    ]);
    expect(r.totals.declined).toBe(0);
    // A report from before the SQL change has no unfunded key: reads 0.
    expect(r.totals.unfunded).toBe(0);
    expect(r.totals.expectedCommission).toBeNull();
    expect(r.totals.messagesSent).toBeNull();
  });

  it('skips a row without a user id and nulls junk fields', () => {
    const r = parseAgentResultsReport({
      rows: [
        null,
        'x',
        { name: 'no id' },
        {
          user_id: 'u2',
          name: 7,
          submitted: -1,
          approved: 1.5,
          declined: '2',
          approved_amount: '12.345',
          expected_commission: '-1.00',
          messages_sent: 'lots',
          calls_made: -3,
        },
      ],
    });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      userId: 'u2',
      name: '',
      submitted: 0,
      approved: 0,
      declined: 0,
      unfunded: 0,
      approvedAmount: null,
      expectedCommission: null,
      messagesSent: null,
      callsMade: null,
    });
  });

  it('answers an empty report for junk', () => {
    for (const raw of [null, 'x', [], { rows: 'x' }]) {
      const r = parseAgentResultsReport(raw);
      expect(r.rows).toEqual([]);
      expect(r.totals.submitted).toBe(0);
    }
  });
});

describe('approvalRate', () => {
  it('counts unfunded in the denominator, never as declined', () => {
    expect(approvalRate({ approved: 1, declined: 1, unfunded: 2 })).toBe(25);
    expect(approvalRate({ approved: 3, declined: 0, unfunded: 1 })).toBe(75);
  });

  it('is approved over approved plus declined', () => {
    expect(approvalRate({ approved: 2, declined: 1, unfunded: 0 })).toBe(66.7);
    expect(approvalRate({ approved: 0, declined: 4, unfunded: 0 })).toBe(0);
    expect(approvalRate({ approved: 3, declined: 0, unfunded: 0 })).toBe(100);
  });
  it('is null when nothing closed', () => {
    expect(approvalRate({ approved: 0, declined: 0, unfunded: 0 })).toBeNull();
    expect(approvalRate({ approved: 0, declined: 0, unfunded: 2 })).toBe(0);
  });
});

describe('flagBusyNoResults', () => {
  it('flags busy people with nothing submitted or approved', () => {
    const flagged = flagBusyNoResults([
      row('busy', { messagesSent: 80, callsMade: 20 }),
      row('quiet', { messagesSent: 5, callsMade: 0 }),
      row('producer', { messagesSent: 200, submitted: 1 }),
      row('closer', { messagesSent: 90, approved: 1 }),
    ]);
    // Median of 100, 5, 200, 90 is 95: only "busy" is at or above it
    // with no results.
    expect([...flagged]).toEqual(['busy']);
  });

  it('flags a tie with the median', () => {
    const flagged = flagBusyNoResults([
      row('a', { messagesSent: 10 }),
      row('b', { messagesSent: 10 }),
      row('c', { messagesSent: 10, submitted: 2 }),
    ]);
    expect([...flagged].sort()).toEqual(['a', 'b']);
  });

  it('never flags zero activity, and ignores it for the median', () => {
    const flagged = flagBusyNoResults([
      row('idle', { messagesSent: 0, callsMade: 0 }),
      row('idle2', { messagesSent: 0 }),
      row('one', { callsMade: 3 }),
    ]);
    expect([...flagged]).toEqual(['one']);
    expect(
      flagBusyNoResults([row('z', { messagesSent: 0, callsMade: 0 })]).size
    ).toBe(0);
  });

  it('flags nobody when every activity figure is null', () => {
    expect(flagBusyNoResults([row('a'), row('b')]).size).toBe(0);
    expect(flagBusyNoResults([]).size).toBe(0);
  });
});

describe('agentResultsColumns', () => {
  it('hides a column whose values are all null', () => {
    const report = parseAgentResultsReport({
      rows: [{ user_id: 'u', messages_sent: 3 }],
      totals: { messages_sent: 3 },
    });
    expect(agentResultsColumns(report)).toEqual({
      commission: false,
      messages: true,
      calls: false,
    });
  });
});

describe('agentResultsCsvRows', () => {
  it('writes a header, one row per person and a totals row', () => {
    const report = parseAgentResultsReport({
      rows: [
        {
          user_id: 'u1',
          name: 'Amal',
          role: 'agent',
          approved: 1,
          declined: 1,
          unfunded: 2,
          approved_amount: '100.00',
          messages_sent: 9,
        },
      ],
      totals: {
        approved: 1,
        declined: 1,
        unfunded: 2,
        approved_amount: '100.00',
      },
    });
    const labels = {
      person: 'Person',
      role: 'Role',
      submitted: 'Submitted',
      approved: 'Approved',
      declined: 'Declined',
      unfunded: 'Unfunded',
      approvalRate: 'Rate',
      approvedAmount: 'Amount',
      expectedCommission: 'Commission',
      messagesSent: 'Messages',
      callsMade: 'Calls',
      busyNoResults: 'Busy',
      total: 'Total',
      yes: 'Yes',
      roleLabel: (role: string) => (role === 'agent' ? 'Agent' : role),
    };
    const { header, rows } = agentResultsCsvRows(report, labels);
    expect(header).toHaveLength(12);
    expect(header[0]).toBe('Person');
    expect(rows).toEqual([
      ['Amal', 'Agent', 0, 1, 1, 2, 25, '100.00', null, 9, null, ''],
      ['Total', '', 0, 1, 1, 2, 25, '100.00', null, null, null, ''],
    ]);
  });
});

describe('noOutcomes', () => {
  const zero = {
    submitted: 0,
    approved: 0,
    declined: 0,
    unfunded: 0,
    approvedAmount: '0.00',
    expectedCommission: null,
    messagesSent: 40,
    callsMade: 3,
  };
  it('is true when nothing was submitted, approved or declined', () => {
    expect(noOutcomes(zero)).toBe(true);
  });
  it('is false as soon as any outcome exists', () => {
    expect(noOutcomes({ ...zero, submitted: 1 })).toBe(false);
    expect(noOutcomes({ ...zero, approved: 1 })).toBe(false);
    expect(noOutcomes({ ...zero, declined: 1 })).toBe(false);
    expect(noOutcomes({ ...zero, unfunded: 1 })).toBe(false);
  });
});
