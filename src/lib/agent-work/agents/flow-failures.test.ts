import { describe, expect, it } from 'vitest';

import { parseFlowFailureArgs } from '../tools/tools';

import { planFlowFailures, type FlowFailureRow } from './flow-failures';
import { FLOW_FAILURE_MIN, FLOW_LOOKBACK_DAYS } from './keys';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const F1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const F2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const AUTHOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NOW = new Date('2026-12-17T10:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const row = (over: Partial<FlowFailureRow> = {}): FlowFailureRow => ({
  account_id: A,
  flow_id: F1,
  // As PostgREST writes a timestamptz the SQL cut to the millisecond.
  since: '2026-12-15T08:00:00.123+00:00',
  failed_runs: 4,
  assignee: AUTHOR,
  ...over,
});

const plan = (rows: FlowFailureRow[]) =>
  planFlowFailures({ accountId: A, rows, now: NOW });

describe('planFlowFailures', () => {
  it('proposes each flow once, `since` written as toISOString writes it', () => {
    const out = plan([row(), row({ flow_id: F2, failed_runs: 1 })]);
    expect(out).toEqual([
      {
        flowId: F1,
        since: '2026-12-15T08:00:00.123Z',
        failedRuns: 4,
        assignee: AUTHOR,
      },
      {
        flowId: F2,
        since: '2026-12-15T08:00:00.123Z',
        failedRuns: 1,
        assignee: AUTHOR,
      },
    ]);
    // The tool's own parser takes what the plan stores.
    for (const p of out)
      expect(
        parseFlowFailureArgs({ flowId: p.flowId, since: p.since })
      ).toEqual({ flowId: p.flowId, since: p.since });
  });

  it("never proposes another workspace's flow", () => {
    expect(plan([row({ account_id: B })])).toEqual([]);
  });

  it('leaves out a flow with nobody to ask', () => {
    for (const assignee of [null, ''])
      expect(plan([row({ assignee })])).toEqual([]);
  });

  it('leaves out a flow under the minimum, or with a count that is not one', () => {
    for (const failed_runs of [FLOW_FAILURE_MIN - 1, -2, 1.5, NaN])
      expect(plan([row({ failed_runs })]), String(failed_runs)).toEqual([]);
  });

  it('takes only a first failure in the window, not a bad or future time', () => {
    const at = (ms: number) => new Date(ms).toISOString();
    const edge = NOW.getTime() - FLOW_LOOKBACK_DAYS * DAY_MS;
    for (const since of [at(edge - 2), at(NOW.getTime() + 1), '', 'soon'])
      expect(plan([row({ since })]), since).toEqual([]);
    for (const since of [at(edge), at(NOW.getTime())])
      expect(plan([row({ since })]), since).toHaveLength(1);
  });

  it('proposes a flow once, even if the answer repeats it', () => {
    expect(
      plan([row(), row({ flow_id: F1.toUpperCase() }), row()])
    ).toHaveLength(1);
  });
});
