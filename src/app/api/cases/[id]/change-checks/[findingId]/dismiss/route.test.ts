import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  store: { get: vi.fn(), role: vi.fn() },
  from: vi.fn(),
  rpc: vi.fn(),
  own: { data: null as unknown, error: null as unknown },
  eqs: [] as [string, unknown][],
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/cases/server', () => ({ caseStore: () => m.store }));

import { POST } from './route';

const ID = '11111111-1111-4111-8111-111111111111';
const F = '22222222-2222-4222-8222-222222222222';

const chain = () => {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = (col: string, val: unknown) => (m.eqs.push([col, val]), q);
  q.maybeSingle = async () => m.own;
  return q;
};

beforeEach(() => {
  vi.clearAllMocks();
  m.eqs = [];
  m.own = { data: { id: F }, error: null };
  m.from.mockImplementation(chain);
  m.rpc.mockResolvedValue({
    data: {
      id: F,
      status: 'dismissed',
      resolved_at: '2026-12-14T09:00:00Z',
      dismissed_by: 'u1',
    },
    error: null,
  });
  m.getCurrentAccount.mockResolvedValue({
    accountId: 'a1',
    userId: 'u1',
    role: 'agent',
    department: 'sales',
    supabase: { from: m.from, rpc: m.rpc },
  });
  m.store.get.mockResolvedValue({ id: ID, accountId: 'a1' });
  m.store.role.mockResolvedValue('agent');
});

const call = (id = ID, findingId = F) =>
  POST(new Request('http://x', { method: 'POST' }), {
    params: Promise.resolve({ id, findingId }),
  });
const refuse = (error: Record<string, string>) =>
  m.rpc.mockResolvedValue({ data: null, error });

describe('POST /api/cases/[id]/change-checks/[findingId]/dismiss', () => {
  it("dismisses through the caller's own client", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      finding: {
        id: F,
        status: 'dismissed',
        resolvedAt: '2026-12-14T09:00:00Z',
        dismissedBy: 'u1',
      },
    });
    expect(m.rpc).toHaveBeenCalledWith('change_check_dismiss', { p_id: F });
  });

  it('is 404 for a case of another workspace, before any finding call', async () => {
    m.store.get.mockResolvedValue({ id: ID, accountId: 'a2' });
    expect((await call()).status).toBe(404);
    expect(m.from).not.toHaveBeenCalled();
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('reads the finding only on this case of this workspace', async () => {
    await call();
    expect(m.from).toHaveBeenCalledWith('change_check_findings');
    expect(m.eqs).toEqual(
      expect.arrayContaining([
        ['id', F],
        ['account_id', 'a1'],
        ['case_id', ID],
      ])
    );
  });

  it('is 403 for someone whose department is kept out of cases, before any read', async () => {
    m.getCurrentAccount.mockResolvedValue({
      accountId: 'a1',
      userId: 'u1',
      role: 'agent',
      department: 'hr',
      salesRestricted: true,
      supabase: { from: m.from, rpc: m.rpc },
    });
    expect((await call()).status).toBe(403);
    expect(m.store.get).not.toHaveBeenCalled();
    expect(m.from).not.toHaveBeenCalled();
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('is 404 for a finding that is not on this case', async () => {
    m.own = { data: null, error: null };
    expect((await call()).status).toBe(404);
    expect(m.rpc).not.toHaveBeenCalled();
    expect((await call(ID, 'not-a-uuid')).status).toBe(404);
  });

  it('maps 42501 to 403', async () => {
    refuse({ code: '42501', message: 'not allowed' });
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "You can't dismiss this finding",
    });
  });

  it('maps a resolved finding (55000 RESOLVED) to 409', async () => {
    refuse({ code: '55000', hint: 'RESOLVED', message: 'finding is resolved' });
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'RESOLVED' });
  });

  it('maps 22023 to 400', async () => {
    refuse({ code: '22023', message: 'id is required' });
    expect((await call()).status).toBe(400);
  });

  it('is 500 for any other failure', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    refuse({ code: '57014', message: 'timeout' });
    expect((await call()).status).toBe(500);
    m.rpc.mockResolvedValue({ data: null, error: null });
    m.own = { data: null, error: { code: '57014' } };
    expect((await call()).status).toBe(500);
    log.mockRestore();
  });
});
