import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  store: { get: vi.fn(), role: vi.fn() },
  from: vi.fn(),
  calls: [] as Array<[string, unknown[]]>,
  open: { data: [] as unknown[] | null, error: null as unknown },
  closed: { data: [] as unknown[] | null, error: null as unknown },
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/cases/server', () => ({ caseStore: () => m.store }));

import { GET } from './route';
import { closedSince } from '@/lib/change-checks/view';

const ID = '11111111-1111-4111-8111-111111111111';

/** A PostgREST builder that records its filters and answers by status filter. */
function builder() {
  const q: Record<string, unknown> = {};
  let which: 'open' | 'closed' = 'open';
  for (const k of ['select', 'eq', 'neq', 'gte', 'order', 'limit'])
    q[k] = (...args: unknown[]) => {
      m.calls.push([k, args]);
      if (k === 'neq') which = 'closed';
      return q;
    };
  q.then = (resolve: (v: unknown) => unknown) =>
    resolve(which === 'open' ? m.open : m.closed);
  return q;
}

const finding = (over: Record<string, unknown> = {}) => ({
  id: 'f-1',
  account_id: 'a1',
  case_id: ID,
  check_key: 'case_final_open_tasks',
  status: 'open',
  maker_user_id: 'u1',
  checker_user_id: 'u-lead',
  evidence: { to_stage: 'Funded', task_count: 1, task_ids: ['t1'] },
  created_at: '2026-12-13T10:00:00Z',
  resolved_at: null,
  dismissed_by: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.calls = [];
  m.open = { data: [finding()], error: null };
  m.closed = { data: [], error: null };
  m.from.mockImplementation(() => builder());
  m.getCurrentAccount.mockResolvedValue({
    accountId: 'a1',
    userId: 'u1',
    role: 'agent',
    department: 'sales',
    supabase: { from: m.from },
  });
  m.store.get.mockResolvedValue({ id: ID, accountId: 'a1' });
  m.store.role.mockResolvedValue('agent');
});

const call = (id = ID) =>
  GET(new Request('http://x'), { params: Promise.resolve({ id }) });

describe('GET /api/cases/[id]/change-checks', () => {
  it("answers the case's findings read through the caller's client", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.open).toHaveLength(1);
    expect(body.open[0]).toMatchObject({
      id: 'f-1',
      taskCount: 1,
      canDismiss: true,
    });
    expect(body.closed).toEqual([]);
    expect(m.from).toHaveBeenCalledWith('change_check_findings');
    expect(m.calls).toContainEqual(['eq', ['account_id', 'a1']]);
    expect(m.calls).toContainEqual(['eq', ['case_id', ID]]);
  });

  it('is 404 for a case of another workspace, before any findings read', async () => {
    m.store.get.mockResolvedValue({ id: ID, accountId: 'a2' });
    expect((await call()).status).toBe(404);
    expect(m.store.role).not.toHaveBeenCalled();
    expect(m.from).not.toHaveBeenCalled();
  });

  it('is 404 when the caller cannot read the case, before any findings read', async () => {
    m.store.role.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
    expect(m.from).not.toHaveBeenCalled();
  });

  it('is 403 for someone whose department is kept out of cases, before any read', async () => {
    m.getCurrentAccount.mockResolvedValue({
      accountId: 'a1',
      userId: 'u1',
      role: 'agent',
      department: 'hr',
      salesRestricted: true,
      supabase: { from: m.from },
    });
    expect((await call()).status).toBe(403);
    expect(m.store.get).not.toHaveBeenCalled();
    expect(m.from).not.toHaveBeenCalled();
  });

  it('reads closed findings of the last 30 days only', async () => {
    const now = new Date('2026-12-14T09:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    try {
      expect((await call()).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    expect(m.calls).toContainEqual(['gte', ['resolved_at', closedSince(now)]]);
  });

  it('is 404 for a non-uuid id', async () => {
    expect((await call('nope')).status).toBe(404);
    expect(m.from).not.toHaveBeenCalled();
  });

  it('includes recently closed findings and keeps out rows of another case', async () => {
    m.closed = {
      data: [
        finding({
          id: 'f-2',
          status: 'dismissed',
          resolved_at: '2026-12-13T12:00:00Z',
          dismissed_by: 'u1',
        }),
        finding({ id: 'f-3', case_id: 'other', status: 'resolved' }),
      ],
      error: null,
    };
    const body = await (await call()).json();
    expect(body.closed.map((f: { id: string }) => f.id)).toEqual(['f-2']);
    expect(m.calls).toContainEqual(['neq', ['status', 'open']]);
  });

  it('is 500, never an empty strip, when a read fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.closed = { data: null, error: { code: '57014' } };
    expect((await call()).status).toBe(500);
    log.mockRestore();
  });
});
