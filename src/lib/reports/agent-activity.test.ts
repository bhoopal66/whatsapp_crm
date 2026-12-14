import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import { STAFF_ASSIST_TOOL_SPECS } from '@/lib/staff-assist/tools';

import {
  agentActivitySince,
  groupAgentActivity,
  isAgentActivityPeriod,
  isKnownAgentTool,
  parseAuditRows,
  summariseAgentActivity,
  type AuditRow,
} from './agent-activity';

const U = 'a0000000-0000-4000-8000-000000000001';
const P1 = 'b0000000-0000-4000-8000-000000000001';
const P2 = 'b0000000-0000-4000-8000-000000000002';

let seq = 0;
const row = (over: Partial<AuditRow>): AuditRow => ({
  id: ++seq,
  at: `2026-11-29T08:00:${String(seq).padStart(2, '0')}.000Z`,
  kind: 'decision',
  userId: U,
  runId: 'run-1',
  tool: 'chat_assign',
  pendingId: null,
  outcome: 'ALLOW:ALLOWED',
  ...over,
});

describe('agent activity', () => {
  it('parses rows, a bigint id sent as text included; bad rows dropped', () => {
    expect(
      parseAuditRows([
        {
          id: '42',
          at: '2026-11-29T08:00:00Z',
          kind: 'execution',
          user_id: U,
          run_id: null,
          tool: 'chat_read',
          pending_id: null,
          outcome: 'executed_ok',
        },
        { id: 'x', at: 'a', kind: 'k', outcome: 'o' },
        { id: 1, kind: 'k', outcome: 'o' },
        null,
      ])
    ).toEqual([
      {
        id: 42,
        at: '2026-11-29T08:00:00Z',
        kind: 'execution',
        userId: U,
        runId: null,
        tool: 'chat_read',
        pendingId: null,
        outcome: 'executed_ok',
      },
    ]);
    expect(parseAuditRows('nope')).toEqual([]);
  });

  it('folds one approved write into one line: proposed, confirmed, done', () => {
    const rows = [
      row({ kind: 'decision', outcome: 'NEEDS_CONFIRMATION', pendingId: P1 }),
      row({ kind: 'pending', outcome: 'pending', pendingId: P1 }),
      row({ kind: 'pending', outcome: 'confirmed', pendingId: P1 }),
      row({ kind: 'decision', outcome: 'ALLOW:CONFIRMED', pendingId: P1 }),
      row({ kind: 'pending', outcome: 'consumed', pendingId: P1 }),
      row({ kind: 'execution', outcome: 'executed_ok', pendingId: P1 }),
    ];
    const [a, ...rest] = groupAgentActivity(rows);
    expect(rest).toEqual([]);
    expect(a).toMatchObject({
      key: P1,
      tool: 'chat_assign',
      userId: U,
      status: 'done',
      needsApproval: true,
      approved: true,
      at: rows[0]!.at,
      settledAt: rows[5]!.at,
    });
  });

  it('a declined or expired proposal, a read, a block and an open proposal', () => {
    const actions = groupAgentActivity([
      row({ kind: 'pending', outcome: 'pending', pendingId: P1 }),
      row({ kind: 'pending', outcome: 'denied', pendingId: P1 }),
      row({ kind: 'pending', outcome: 'pending', pendingId: P2 }),
      row({ kind: 'decision', outcome: 'ALLOW:ALLOWED', tool: 'chat_read' }),
      row({ kind: 'execution', outcome: 'executed_ok', tool: 'chat_read' }),
      row({ kind: 'decision', outcome: 'DENY:UNKNOWN_TOOL', tool: 'x' }),
      row({ kind: 'rate_reset', outcome: 'reset', userId: null }),
    ]);
    expect(actions.map((a) => [a.status, a.tool, a.reason])).toEqual([
      ['blocked', 'x', 'UNKNOWN_TOOL'],
      ['done', 'chat_read', null],
      ['proposed', 'chat_assign', null],
      ['declined', 'chat_assign', null],
    ]);
    expect(summariseAgentActivity(actions)).toEqual({
      proposed: 2,
      approved: 0,
      declined: 1,
      done: 1,
      failed: 0,
      blocked: 1,
    });
  });

  it('an approved write that failed counts as approved and failed', () => {
    const actions = groupAgentActivity([
      row({ kind: 'pending', outcome: 'confirmed', pendingId: P1 }),
      row({ kind: 'execution', outcome: 'executed_error', pendingId: P1 }),
    ]);
    expect(actions[0]).toMatchObject({ status: 'failed', approved: true });
    expect(summariseAgentActivity(actions)).toMatchObject({
      proposed: 1,
      approved: 1,
      failed: 1,
    });
  });

  it('periods and known tools', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    expect(agentActivitySince('7d', now).toISOString()).toBe(
      '2026-11-22T12:00:00.000Z'
    );
    expect(agentActivitySince('90d', now).toISOString()).toBe(
      '2026-08-31T12:00:00.000Z'
    );
    expect(isAgentActivityPeriod('30d')).toBe(true);
    expect(isAgentActivityPeriod('1y')).toBe(false);
    expect(isKnownAgentTool('chat_add_note')).toBe(true);
    expect(isKnownAgentTool('case_move')).toBe(false);
  });
});

describe('agent activity tool names', () => {
  it("has words for the case agents' tool, case_task_create", () => {
    expect(isKnownAgentTool('case_task_create')).toBe(true);
    expect(
      (en.AgentActivity.tools as Record<string, string>).case_task_create
    ).toBeTruthy();
  });

  it('has words for every staff assistant tool (messages.test.ts keeps ar and ko in step)', () => {
    const tools = en.AgentActivity.tools as Record<string, string>;
    for (const name of Object.keys(STAFF_ASSIST_TOOL_SPECS)) {
      expect(isKnownAgentTool(name)).toBe(true);
      expect(tools[name]).toBeTruthy();
    }
  });
});
