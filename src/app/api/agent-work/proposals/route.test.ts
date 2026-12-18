import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  getCurrentAccount: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: mocks.requireRole,
  getCurrentAccount: mocks.getCurrentAccount,
}));

import { ForbiddenError } from '@/lib/auth/account';

import { GET } from './route';

const ACCOUNT = 'account-1';
const ME = 'user-1';
const CASE = '33333333-3333-4333-8333-333333333333';
const future = (h: number) =>
  new Date(Date.now() + h * 3_600_000).toISOString();
const past = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

type Result = { data: unknown; error: unknown };

/** A chainable builder that records its calls and resolves `result`. */
function query(result: Result) {
  const calls: [string, unknown[]][] = [];
  const builder: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'gt', 'in', 'or', 'order', 'limit'])
    builder[m] = (...args: unknown[]) => {
      calls.push([m, args]);
      return builder;
    };
  builder.then = (resolve: (v: unknown) => unknown) => resolve(result);
  return { builder, calls };
}

function setup(opts: {
  role?: string;
  open?: Result;
  recent?: Result;
  trust?: Result;
  cases?: Result;
  sessions?: Result;
  flows?: Result;
}) {
  const proposals = [
    query(opts.open ?? { data: [], error: null }),
    query(opts.recent ?? { data: [], error: null }),
  ];
  const trust = query(opts.trust ?? { data: [], error: null });
  const cases = query(opts.cases ?? { data: [], error: null });
  const sessions = query(opts.sessions ?? { data: [], error: null });
  const flows = query(opts.flows ?? { data: [], error: null });
  let p = 0;
  const from = vi.fn((table: string) => {
    if (table === 'agent_proposals') return proposals[p++].builder;
    if (table === 'agent_tool_trust') return trust.builder;
    if (table === 'cases') return cases.builder;
    if (table === 'notetaker_sessions') return sessions.builder;
    if (table === 'flows') return flows.builder;
    throw new Error(`unexpected table ${table}`);
  });
  const ctx = {
    supabase: { from },
    accountId: ACCOUNT,
    userId: ME,
    role: opts.role ?? 'agent',
  };
  mocks.getCurrentAccount.mockResolvedValue(ctx);
  mocks.requireRole.mockResolvedValue(ctx);
  return { from, proposals, trust, cases, sessions, flows };
}

const row = (over: Record<string, unknown>) => ({
  id: 'p-1',
  agent: 'case_agent',
  tool: 'case_move_stage',
  args: { caseId: CASE, from: 'Interested', to: 'Submitted' },
  concept: 'case',
  case_id: CASE,
  reason: 'Docs are in',
  status: 'proposed',
  created_at: past(2),
  expires_at: future(30),
  decided_at: null,
  decided_by: null,
  error_code: null,
  ...over,
});

const get = (scope?: string) =>
  GET(
    new Request(
      `http://localhost/api/agent-work/proposals${scope ? `?scope=${scope}` : ''}`
    )
  );

describe('GET /api/agent-work/proposals', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists mine: open first, then recent, with display fields only', async () => {
    const { proposals, trust } = setup({
      open: { data: [row({})], error: null },
      recent: {
        data: [
          row({
            id: 'p-2',
            tool: 'case_add_note',
            args: { caseId: CASE, body: 'Chase it' },
            status: 'executed',
            decided_at: past(1),
          }),
        ],
        error: null,
      },
      trust: {
        data: [{ tool: 'case_add_note', level: 'suggest' }],
        error: null,
      },
      cases: {
        data: [
          { id: CASE, case_number: 'TC-26-00001-ADC', ref_number: 'SUB-1' },
        ],
        error: null,
      },
    });
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mocks.getCurrentAccount).toHaveBeenCalled();
    expect(mocks.requireRole).not.toHaveBeenCalled();
    expect(body.scope).toBe('mine');
    expect(body.proposals.map((p: { id: string }) => p.id)).toEqual([
      'p-1',
      'p-2',
    ]);
    expect(body.proposals[0]).toEqual({
      id: 'p-1',
      agent: 'case_agent',
      agentLabel: 'Case agent',
      tool: 'case_move_stage',
      concept: 'case',
      case_id: CASE,
      case_ref: 'TC-26-00001-ADC',
      action: { kind: 'move_stage', from: 'Interested', to: 'Submitted' },
      reason: 'Docs are in',
      status: 'proposed',
      created_at: expect.any(String),
      expires_at: expect.any(String),
      decided_at: null,
      decidedByMe: false,
      error_code: null,
      level: 'ask',
      canApprove: true,
    });
    expect(body.proposals[1]).toMatchObject({
      action: { kind: 'add_note', note: 'Chase it' },
      level: 'suggest',
      canApprove: false,
    });
    expect(body.proposals[0]).not.toHaveProperty('args');
    // Scoped to the workspace and to me; open ones by expiry, at most 100.
    expect(proposals[0].calls).toContainEqual(['eq', ['account_id', ACCOUNT]]);
    expect(proposals[0].calls).toContainEqual(['eq', ['assignee_user_id', ME]]);
    expect(proposals[0].calls).toContainEqual(['eq', ['status', 'proposed']]);
    expect(proposals[0].calls).toContainEqual(['limit', [100]]);
    expect(proposals[1].calls).toContainEqual(['limit', [99]]);
    expect(trust.calls).toContainEqual(['eq', ['account_id', ACCOUNT]]);
  });

  it('team scope needs a team leader and leaves out mine', async () => {
    const { proposals } = setup({ role: 'team_leader' });
    const res = await get('team');
    expect(res.status).toBe(200);
    expect(mocks.requireRole).toHaveBeenCalledWith('team_leader');
    expect(proposals[0].calls).toContainEqual([
      'neq',
      ['assignee_user_id', ME],
    ]);
  });

  it('team scope answers the guard’s refusal', async () => {
    setup({});
    mocks.requireRole.mockRejectedValue(new ForbiddenError());
    const res = await get('team');
    expect(res.status).toBe(403);
  });

  it('refuses a sales-restricted department in both scopes, before any read', async () => {
    for (const scope of ['mine', 'team'] as const) {
      const { from } = setup({ role: 'team_leader' });
      const restricted = {
        ...(await mocks.getCurrentAccount()),
        salesRestricted: true,
      };
      mocks.getCurrentAccount.mockResolvedValue(restricted);
      mocks.requireRole.mockResolvedValue(restricted);
      expect((await get(scope)).status).toBe(403);
      expect(from).not.toHaveBeenCalled();
    }
  });

  it('refuses a viewer and an unknown scope', async () => {
    setup({ role: 'viewer' });
    expect((await get()).status).toBe(403);
    expect((await get('everyone')).status).toBe(400);
  });

  it('reads no more once the open list is full', async () => {
    const open = Array.from({ length: 100 }, (_, i) => row({ id: `p-${i}` }));
    const { from } = setup({ open: { data: open, error: null } });
    const body = await (await get()).json();
    expect(body.proposals).toHaveLength(100);
    expect(
      from.mock.calls.filter(([t]) => t === 'agent_proposals')
    ).toHaveLength(1);
  });

  it('says whether I decided it, never who did', async () => {
    setup({
      recent: {
        data: [
          row({
            id: 'mine',
            status: 'approved',
            decided_by: ME,
            decided_at: past(1),
          }),
          row({
            id: 'theirs',
            status: 'approved',
            decided_by: 'user-2',
            decided_at: past(1),
          }),
        ],
        error: null,
      },
    });
    const body = await (await get()).json();
    expect(
      body.proposals.map((p: { id: string; decidedByMe: boolean }) => [
        p.id,
        p.decidedByMe,
      ])
    ).toEqual([
      ['mine', true],
      ['theirs', false],
    ]);
    for (const p of body.proposals) expect(p).not.toHaveProperty('decided_by');
  });

  it('shows an approval past its time that never ran as expired', async () => {
    setup({
      recent: {
        data: [
          row({
            status: 'approved',
            decided_by: ME,
            decided_at: past(30),
            expires_at: past(1),
          }),
        ],
        error: null,
      },
    });
    const body = await (await get()).json();
    expect(body.proposals[0].status).toBe('expired');
  });

  it('shows a proposal past its time but not yet swept as expired', async () => {
    setup({
      recent: { data: [row({ expires_at: past(1) })], error: null },
    });
    const body = await (await get()).json();
    expect(body.proposals[0].status).toBe('expired');
  });

  it("adds a meeting item's words and a flow's name, read through my own access, and never stores them", async () => {
    const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const HIDDEN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
    const FLOW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const caseless = { concept: 'notetaker_session', case_id: null };
    const { from, sessions, flows } = setup({
      open: {
        data: [
          row({
            id: 'p-m',
            tool: 'meeting_action_task',
            args: { sessionId: SESSION, itemIndex: 1 },
            ...caseless,
          }),
          row({
            id: 'p-h',
            tool: 'meeting_action_task',
            args: { sessionId: HIDDEN, itemIndex: 0 },
            ...caseless,
          }),
          row({
            id: 'p-f',
            tool: 'flow_failure_task',
            args: { flowId: FLOW, since: '2026-12-10T08:00:00.000Z' },
            concept: 'flow',
            case_id: null,
          }),
        ],
        error: null,
      },
      sessions: {
        data: [
          {
            id: SESSION,
            notes: {
              summary: 'We met',
              action_items: [
                { task: 'Send the offer', owner: null, due: null },
                { task: 'Call the bank', owner: null, due: null },
              ],
            },
          },
        ],
        error: null,
      },
      flows: { data: [{ id: FLOW, name: 'Welcome' }], error: null },
    });
    const body = await (await get()).json();
    const [meeting, hidden, flow] = body.proposals;
    expect(meeting).toMatchObject({
      action: { kind: 'meeting_task', sessionId: SESSION, itemIndex: 1 },
      item_text: 'Call the bank',
      case_ref: null,
    });
    expect(meeting).not.toHaveProperty('flow_name');
    // A session RLS did not hand me: the row shows, without its words.
    expect(hidden.item_text).toBeNull();
    expect(flow).toMatchObject({
      action: { kind: 'flow_failure', flowId: FLOW },
      flow_name: 'Welcome',
    });
    expect(flow).not.toHaveProperty('item_text');
    // Read through my own client, in my workspace, only the ids listed.
    expect(sessions.calls).toEqual([
      ['select', ['id, notes']],
      ['eq', ['account_id', ACCOUNT]],
      ['in', ['id', [SESSION, HIDDEN]]],
    ]);
    expect(flows.calls).toEqual([
      ['select', ['id, name']],
      ['eq', ['account_id', ACCOUNT]],
      ['in', ['id', [FLOW]]],
    ]);
    expect(from).not.toHaveBeenCalledWith('cases');
  });

  it("still lists a meeting's or a flow's proposal when its words cannot be read", async () => {
    const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const FLOW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    setup({
      open: {
        data: [
          row({
            id: 'p-m',
            tool: 'meeting_action_task',
            args: { sessionId: SESSION, itemIndex: 0 },
            concept: 'notetaker_session',
            case_id: null,
          }),
          row({
            id: 'p-f',
            tool: 'flow_failure_task',
            args: { flowId: FLOW, since: '2026-12-10T08:00:00.000Z' },
            concept: 'flow',
            case_id: null,
          }),
        ],
        error: null,
      },
      sessions: { data: null, error: new Error('down') },
      flows: { data: null, error: new Error('down') },
    });
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.proposals[0].item_text).toBeNull();
    expect(body.proposals[1].flow_name).toBeNull();
  });

  it('reads no session or flow when no proposal names one', async () => {
    const { from } = setup({ open: { data: [row({})], error: null } });
    await get();
    expect(from).not.toHaveBeenCalledWith('notetaker_sessions');
    expect(from).not.toHaveBeenCalledWith('flows');
  });

  it('fails as a whole when a read fails', async () => {
    setup({ open: { data: null, error: new Error('down') } });
    expect((await get()).status).toBe(500);
  });
});
