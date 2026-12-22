// /api/v1/activities/{id}: a key removes only what was logged through
// the API; a person's entry is theirs.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  row: null as unknown,
  deletes: 0,
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acct-1',
    keyId: 'key-1',
    scopes: ['activities:read', 'activities:write'],
    supabase: {
      from() {
        const b: Record<string, unknown> = {};
        for (const f of ['select', 'eq', 'is', 'in', 'or']) b[f] = () => b;
        b.delete = () => {
          m.deletes += 1;
          return b;
        };
        b.maybeSingle = async () => ({ data: m.row, error: null });
        b.then = (r: (v: unknown) => unknown) =>
          Promise.resolve({ data: [], error: null }).then(r);
        return b;
      },
    },
  }),
}));

import { DELETE, GET } from './route';

const ID = '44444444-4444-4444-8444-444444444444';
const params = (id = ID) => ({ params: Promise.resolve({ id }) });
const del = (id = ID) =>
  DELETE(new Request(`http://x/api/v1/activities/${id}`), params(id));

beforeEach(() => {
  m.row = { id: ID, created_by: null };
  m.deletes = 0;
});

describe('/api/v1/activities/{id}', () => {
  it('removes an activity logged through the API', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(m.deletes).toBe(1);
  });

  it("refuses a person's activity with 403", async () => {
    m.row = { id: ID, created_by: 'u1' };
    expect((await del()).status).toBe(403);
    expect(m.deletes).toBe(0);
  });

  it('answers 404 for a malformed or foreign id', async () => {
    expect((await del('nope')).status).toBe(404);
    m.row = null;
    expect((await del()).status).toBe(404);
    expect((await GET(new Request('http://x'), params())).status).toBe(404);
    expect(m.deletes).toBe(0);
  });
});
