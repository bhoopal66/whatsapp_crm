// GET /api/v1/members: needs members:read, reads only active staff of
// this workspace, filters by team and role, and refuses bad filters.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  calls: [] as [string, string, unknown[]][],
  lists: {} as Record<string, unknown[]>,
  counts: {} as Record<string, number>,
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { GET } from './route';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const T1 = '11111111-1111-4111-8111-111111111111';

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      for (const f of ['select', 'eq', 'in', 'is', 'limit', 'order'])
        b[f] = (...args: unknown[]) => {
          m.calls.push([table, f, args]);
          return b;
        };
      b.then = (r: (v: unknown) => unknown) =>
        Promise.resolve({
          data: m.lists[table] ?? [],
          count: m.counts[table] ?? (m.lists[table] ?? []).length,
          error: null,
        }).then(r);
      return b;
    },
  };
}
const has = (table: string, f: string, args: unknown[]) =>
  m.calls.some(
    ([t, ff, a]) =>
      t === table && ff === f && JSON.stringify(a) === JSON.stringify(args)
  );
const get = (q = '') => GET(new Request(`http://x/api/v1/members${q}`));

beforeEach(() => {
  m.calls = [];
  m.counts = {};
  m.lists = {
    profiles: [
      { user_id: A, full_name: 'Omar', account_role: 'agent' },
      { user_id: B, full_name: 'Huda', account_role: 'team_leader' },
    ],
    teams: [{ id: T1, name: 'North', leader_user_id: B }],
    team_members: [{ team_id: T1, user_id: A }],
  };
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
});

describe('GET /api/v1/members', () => {
  it('needs members:read', async () => {
    await get();
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'members:read'
    );
  });

  it("reads only this workspace's active staff, and only roster columns", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(
      has('profiles', 'select', [
        'user_id, full_name, account_role',
        { count: 'exact' },
      ])
    ).toBe(true);
    expect(has('profiles', 'eq', ['account_id', 'acct'])).toBe(true);
    expect(has('profiles', 'is', ['deactivated_at', null])).toBe(true);
    expect(
      has('profiles', 'in', [
        'account_role',
        ['viewer', 'agent', 'team_leader', 'admin', 'owner'],
      ])
    ).toBe(true);
    expect(has('teams', 'eq', ['account_id', 'acct'])).toBe(true);
    expect(has('team_members', 'eq', ['account_id', 'acct'])).toBe(true);
    const { data } = await res.json();
    expect(data.map((p: { name: string }) => p.name)).toEqual(['Huda', 'Omar']);
    expect(data[1].team.leader).toEqual({ user_id: B, name: 'Huda' });
  });

  it('filters by team and by role', async () => {
    let { data } = await (await get(`?team_id=${T1}`)).json();
    expect(data.map((p: { user_id: string }) => p.user_id)).toEqual([A]);
    ({ data } = await (await get('?role=team_leader')).json());
    expect(data.map((p: { user_id: string }) => p.user_id)).toEqual([B]);
  });

  it.each([
    ['?team_id=nope', "'team_id' must be a uuid"],
    ['?role=bank_guest', "'role' must be one of"],
    [`?team_id=${T1}&team_id=${T1}`, "'team_id' may be given once"],
  ])('%s is a 400', async (q, message) => {
    const res = await get(q);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain(message);
  });

  it.each(['profiles', 'teams', 'team_members'])(
    'a %s read cut short by the row cap is a 500, not a partial roster',
    async (table) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      m.counts[table] = (m.lists[table] ?? []).length + 1;
      const res = await get();
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error.code).toBe('internal');
      expect(body.error.message).toBe('Failed to list members');
      expect(body.data).toBeUndefined();
    }
  );

  it('asks for exact counts and a stable profile order', async () => {
    await get();
    for (const t of ['profiles', 'teams', 'team_members'])
      expect(
        m.calls.some(
          ([tt, f, a]) =>
            tt === t &&
            f === 'select' &&
            (a[1] as { count?: string })?.count === 'exact'
        )
      ).toBe(true);
    expect(has('profiles', 'order', ['user_id'])).toBe(true);
  });

  it('a read error is a 500 without detail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = db();
    m.requireApiKey.mockResolvedValue({
      accountId: 'acct',
      supabase: {
        from(table: string) {
          const b = failing.from(table);
          if (table === 'teams')
            b.then = (r: (v: unknown) => unknown) =>
              Promise.resolve({ data: null, error: { code: '42P01' } }).then(r);
          return b;
        },
      },
    });
    const res = await get();
    expect(res.status).toBe(500);
    expect((await res.json()).error.message).toBe('Failed to list members');
  });
});
