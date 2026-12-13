import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  setTrust: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));
vi.mock('@/lib/agent-work/proposals', () => ({ setTrust: mocks.setTrust }));

import { agentCatalogue } from '@/lib/agent-work/catalogue';

import { GET, POST } from './route';

type Result = { data: unknown; error: unknown };

function query(results: Result[]) {
  const calls: [string, unknown[]][] = [];
  const builder: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'gte', 'order', 'range'])
    builder[m] = (...args: unknown[]) => {
      calls.push([m, args]);
      return builder;
    };
  builder.then = (resolve: (v: unknown) => unknown) =>
    resolve(results.shift() ?? { data: [], error: null });
  return { builder, calls };
}

const recent = new Date(Date.now() - 86_400_000).toISOString();

function setup(trust: Result, proposals: Result[]) {
  const t = query([trust]);
  const p = query(proposals);
  const from = vi.fn((table: string) =>
    table === 'agent_tool_trust' ? t.builder : p.builder
  );
  mocks.requireRole.mockResolvedValue({
    supabase: { from },
    accountId: 'account-1',
    role: 'admin',
  });
  return { t, p };
}

describe('GET /api/agent-work/trust', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists every catalogue tool with its level, record and raise state', async () => {
    const rows = [
      ...Array.from({ length: 19 }, () => ({
        tool: 'case_add_note',
        status: 'executed',
        decided_at: recent,
      })),
      { tool: 'case_add_note', status: 'rejected', decided_at: recent },
      // A run not settled yet counts neither way.
      { tool: 'case_move_stage', status: 'running', decided_at: recent },
      { tool: 'case_move_stage', status: 'approved', decided_at: recent },
      { tool: 'case_move_stage', status: 'executed', decided_at: recent },
    ];
    const { t, p } = setup(
      { data: [{ tool: 'case_move_stage', level: 'suggest' }], error: null },
      [{ data: rows, error: null }]
    );
    const res = await GET();
    expect(res.status).toBe(200);
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    const body = await res.json();
    expect(body.tools).toHaveLength(agentCatalogue().length);
    expect(body.truncated).toBe(false);
    const note = body.tools.find(
      (x: { name: string }) => x.name === 'case_add_note'
    );
    expect(note).toMatchObject({
      level: 'ask',
      decided: 20,
      approved: 19,
      approvedRatio: 0.95,
      raiseBlock: null,
    });
    const move = body.tools.find(
      (x: { name: string }) => x.name === 'case_move_stage'
    );
    expect(move).toMatchObject({
      level: 'suggest',
      decided: 1,
      approved: 1,
      raiseBlock: { why: 'track_record', needDecided: 19, rateTooLow: false },
    });
    expect(t.calls).toContainEqual(['eq', ['account_id', 'account-1']]);
    expect(p.calls).toContainEqual(['eq', ['account_id', 'account-1']]);
    expect(p.calls).toContainEqual(['range', [0, 999]]);
  });

  it('reads the record page by page', async () => {
    const full = Array.from({ length: 1000 }, () => ({
      tool: 'case_add_note',
      status: 'executed',
      decided_at: recent,
    }));
    const { p } = setup({ data: [], error: null }, [
      { data: full, error: null },
      { data: full.slice(0, 5), error: null },
    ]);
    const body = await (await GET()).json();
    expect(
      body.tools.find((x: { name: string }) => x.name === 'case_add_note')
        .decided
    ).toBe(1005);
    expect(p.calls).toContainEqual(['range', [1000, 1999]]);
  });

  it('answers the admin guard’s refusal', async () => {
    mocks.requireRole.mockRejectedValue(new Error('Forbidden'));
    expect((await GET()).status).toBe(403);
  });
});

describe('POST /api/agent-work/trust', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireRole.mockResolvedValue({ supabase: { user: true } });
  });
  const post = (body: unknown) =>
    POST(
      new Request('http://localhost/api/agent-work/trust', {
        method: 'POST',
        body: JSON.stringify(body),
      })
    );

  it('sets through setTrust as the caller', async () => {
    mocks.setTrust.mockResolvedValue({
      ok: true,
      tool: 'case_add_note',
      level: 'suggest',
      setAt: '2026-12-13T00:00:00Z',
    });
    const res = await post({ tool: 'case_add_note', level: 'suggest' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      tool: 'case_add_note',
      level: 'suggest',
      setAt: '2026-12-13T00:00:00Z',
    });
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    expect(mocks.setTrust).toHaveBeenCalledWith(
      { user: true },
      'case_add_note',
      'suggest'
    );
  });

  it.each([
    ['UNKNOWN_TOOL', 400],
    ['AGENT_TRUST_INVALID', 400],
    ['AGENT_TRUST_ROLE', 403],
    ['AGENT_TRUST_NEVER_AUTO', 400],
    ['AGENT_TRUST_TRACK_RECORD', 400],
    ['FAILED', 500],
  ])('maps %s to %i with a plain message', async (code, status) => {
    mocks.setTrust.mockResolvedValue({ ok: false, code });
    const res = await post({ tool: 'case_add_note', level: 'auto' });
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(body.error).not.toMatch(/AGENT_|_/);
  });

  it('refuses a bad body before any call', async () => {
    expect((await post({ level: 'ask' })).status).toBe(400);
    expect(
      (await post({ tool: 'case_add_note', level: 'always' })).status
    ).toBe(400);
    expect(mocks.setTrust).not.toHaveBeenCalled();
  });

  it('names the role Superadmin, never owner', async () => {
    mocks.setTrust.mockResolvedValue({ ok: false, code: 'AGENT_TRUST_ROLE' });
    const body = await (
      await post({ tool: 'case_add_note', level: 'ask' })
    ).json();
    expect(body.error).toMatch(/Superadmin/);
    expect(body.error).not.toMatch(/owner/i);
  });
});
