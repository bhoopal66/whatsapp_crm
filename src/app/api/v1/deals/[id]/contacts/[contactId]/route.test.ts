// /api/v1/deals/{id}/contacts/{contactId}: the workspace checks a PUT
// makes (the service role skips the row rules), insert vs role change,
// and DELETE of a contact not on the deal.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  deal: { id: 'd' } as unknown,
  contact: { id: 'c' } as unknown,
  existing: null as unknown,
  written: [] as [string, unknown][],
  deleted: [] as unknown[],
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acct-1',
    keyId: 'key-1',
    scopes: ['deals:read', 'deals:write'],
    supabase: {
      from(table: string) {
        const b: Record<string, unknown> = {};
        for (const f of ['select', 'eq', 'in', 'or']) b[f] = () => b;
        b.insert = (row: unknown) => {
          m.written.push(['insert', row]);
          return b;
        };
        b.upsert = (row: unknown, opts: unknown) => {
          m.written.push(['upsert', { row, opts }]);
          return b;
        };
        b.delete = () => {
          b.select = async () => ({ data: m.deleted, error: null });
          return b;
        };
        b.maybeSingle = async () => ({
          data:
            table === 'deals'
              ? m.deal
              : table === 'contacts'
                ? m.contact
                : m.existing,
          error: null,
        });
        b.single = async () => ({
          data: {
            deal_id: D,
            contact_id: C,
            role: 'champion',
            added_by: null,
            created_at: 't',
            updated_at: 't',
          },
          error: null,
        });
        return b;
      },
    },
  }),
}));

import { DELETE, PUT } from './route';

const D = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const params = (id = D, contactId = C) => ({
  params: Promise.resolve({ id, contactId }),
});
const put = (body: unknown, p = params()) =>
  PUT(
    new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }),
    p
  );

beforeEach(() => {
  m.deal = { id: D };
  m.contact = { id: C };
  m.existing = null;
  m.written = [];
  m.deleted = [];
});

describe('PUT /api/v1/deals/{id}/contacts/{contactId}', () => {
  it('adds a contact with a role (201), in this workspace', async () => {
    const res = await put({ role: 'champion' });
    expect(res.status).toBe(201);
    expect(m.written[0]).toEqual([
      'upsert',
      {
        row: {
          deal_id: D,
          contact_id: C,
          account_id: 'acct-1',
          role: 'champion',
        },
        opts: { onConflict: 'deal_id,contact_id' },
      },
    ]);
  });
  it('changes the role of a contact already on the deal (200)', async () => {
    m.existing = { deal_id: D };
    const res = await put({ role: 'blocker' });
    expect(res.status).toBe(200);
    expect(m.written[0]?.[0]).toBe('upsert');
  });
  it('refuses a bad role or an extra field before any write', async () => {
    expect((await put({ role: 'boss' })).status).toBe(400);
    expect((await put({ role: 'user', note: 'x' })).status).toBe(400);
    expect(m.written).toEqual([]);
  });
  it('answers 404 for a deal or contact of another workspace', async () => {
    m.deal = null;
    expect((await put({ role: 'user' })).status).toBe(404);
    m.deal = { id: D };
    m.contact = null;
    expect((await put({ role: 'user' })).status).toBe(404);
    expect((await put({ role: 'user' }, params('nope'))).status).toBe(404);
    expect(m.written).toEqual([]);
  });
});

describe('DELETE /api/v1/deals/{id}/contacts/{contactId}', () => {
  it('removes a contact on the deal, 404 for one that is not', async () => {
    m.deleted = [{ deal_id: D }];
    expect((await DELETE(new Request('http://x'), params())).status).toBe(200);
    m.deleted = [];
    expect((await DELETE(new Request('http://x'), params())).status).toBe(404);
  });
});
