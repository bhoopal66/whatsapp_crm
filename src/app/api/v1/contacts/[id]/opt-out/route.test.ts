// POST /api/v1/contacts/{id}/opt-out: needs contacts:opt_out; stamps
// opted_out_at only where it is empty, in the key's account; a contact
// already opted out is answered as it is without a write; a foreign
// contact is 404; any field in the body is 400 (it cannot clear).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  getContactById: vi.fn(),
  updates: [] as Record<string, unknown>[],
  calls: [] as [string, unknown[]][],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));
vi.mock('@/lib/api/v1/contacts', () => ({
  getContactById: m.getContactById,
}));

import { POST } from './route';

const ID = '11111111-1111-4111-8111-111111111111';
const STAMP = '2026-12-05T06:00:00.000Z';

function db() {
  return {
    from() {
      const b: Record<string, unknown> = {};
      for (const f of ['eq', 'is'])
        b[f] = (...args: unknown[]) => {
          m.calls.push([f, args]);
          return b;
        };
      Object.assign(b, {
        update: (row: Record<string, unknown>) => {
          m.updates.push(row);
          return b;
        },
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve({ error: null }).then(r),
      });
      return b;
    },
  };
}

const post = (body?: string, id = ID) =>
  POST(
    new Request(`http://x/api/v1/contacts/${id}/opt-out`, {
      method: 'POST',
      body,
    }),
    { params: Promise.resolve({ id }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.updates = [];
  m.calls = [];
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
  m.getContactById
    .mockResolvedValueOnce({ id: ID, opted_out_at: null })
    .mockResolvedValueOnce({ id: ID, opted_out_at: STAMP });
});

describe('POST /api/v1/contacts/{id}/opt-out', () => {
  it('stamps an empty opt-out in the key account, with contacts:opt_out', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'contacts:opt_out'
    );
    expect(m.updates).toHaveLength(1);
    expect(Object.keys(m.updates[0])).toEqual(['opted_out_at']);
    expect(m.calls).toContainEqual(['eq', ['account_id', 'acct']]);
    expect(m.calls).toContainEqual(['is', ['opted_out_at', null]]);
    expect((await res.json()).data.opted_out_at).toBe(STAMP);
  });

  it('accepts an empty JSON object', async () => {
    expect((await post('{}')).status).toBe(200);
  });

  it('answers a contact already opted out as it is, writing nothing', async () => {
    m.getContactById.mockReset();
    m.getContactById.mockResolvedValue({ id: ID, opted_out_at: STAMP });
    const res = await post();
    expect(res.status).toBe(200);
    expect(m.updates).toEqual([]);
  });

  it('answers 404 for a contact it cannot find, writing nothing', async () => {
    m.getContactById.mockReset();
    m.getContactById.mockResolvedValue(null);
    expect((await post()).status).toBe(404);
    expect((await post(undefined, 'nope')).status).toBe(404);
    expect(m.updates).toEqual([]);
  });

  it.each(['{"opted_out_at":null}', '{"opted_out":false}', '[]', 'not json'])(
    'refuses a body (%s) without writing: it cannot clear',
    async (body) => {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(m.updates).toEqual([]);
    }
  );
});
