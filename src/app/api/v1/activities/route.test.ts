// /api/v1/activities: the list's filters (a customer's activities
// include those on their deals) and the workspace checks a POST makes
// before it writes, since the service role skips the row rules.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  deal: null as unknown,
  contact: null as unknown,
  dealsOfContact: [] as { id: string }[],
  rows: [] as Record<string, unknown>[],
  inserted: null as unknown,
  insertError: null as unknown,
  calls: [] as [string, string, unknown[]][],
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acct-1',
    keyId: 'key-1',
    scopes: ['activities:read', 'activities:write'],
    supabase: {
      from(table: string) {
        const b: Record<string, unknown> = {};
        for (const f of [
          'select',
          'eq',
          'in',
          'or',
          'gte',
          'lt',
          'order',
          'limit',
          'insert',
        ])
          b[f] = (...args: unknown[]) => {
            m.calls.push([table, f, args]);
            return b;
          };
        b.maybeSingle = async () => ({
          data:
            table === 'deals'
              ? m.deal
              : table === 'contacts'
                ? m.contact
                : null,
          error: null,
        });
        b.single = async () => ({ data: m.inserted, error: m.insertError });
        b.then = (r: (v: unknown) => unknown) =>
          Promise.resolve(
            table === 'sales_activities'
              ? { data: m.rows, error: null }
              : table === 'deals'
                ? { data: m.dealsOfContact, error: null }
                : { data: [], error: null }
          ).then(r);
        return b;
      },
    },
  }),
}));

import { GET, POST } from './route';

const D = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const C2 = '55555555-5555-4555-8555-555555555555';
const has = (t: string, f: string, args: unknown[]) =>
  m.calls.some(
    ([tt, ff, a]) =>
      tt === t && ff === f && JSON.stringify(a) === JSON.stringify(args)
  );
const post = (body: unknown) =>
  POST(
    new Request('http://x/api/v1/activities', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );
const body = {
  kind: 'call',
  occurred_at: '2026-12-01T09:00:00Z',
  title: 'Called Omar',
};

beforeEach(() => {
  m.deal = { contact_id: C };
  m.contact = { id: C };
  m.dealsOfContact = [];
  m.rows = [];
  m.inserted = {
    id: 'a1',
    deal_id: D,
    contact_id: C,
    kind: 'call',
    occurred_at: '2026-12-01T09:00:00Z',
    title: 'Called Omar',
    summary: null,
    created_by: null,
    created_at: 't',
  };
  m.insertError = null;
  m.calls = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('GET /api/v1/activities', () => {
  it("reads a customer's activities on them and on their deals", async () => {
    m.dealsOfContact = [{ id: D }];
    const res = await GET(
      new Request(`http://x/api/v1/activities?contact_id=${C}&kind=call`)
    );
    expect(res.status).toBe(200);
    expect(has('sales_activities', 'eq', ['account_id', 'acct-1'])).toBe(true);
    expect(has('deals', 'eq', ['contact_id', C])).toBe(true);
    expect(
      has('sales_activities', 'or', [`contact_id.eq.${C},deal_id.in.(${D})`])
    ).toBe(true);
    expect(has('sales_activities', 'eq', ['kind', 'call'])).toBe(true);
  });

  it('refuses a bad filter before any read', async () => {
    for (const q of [
      'kind=fax',
      'deal_id=nope',
      `deal_id=${D}&deal_id=${D}`,
      'since=yesterday',
    ]) {
      m.calls = [];
      const res = await GET(new Request(`http://x/api/v1/activities?${q}`));
      expect(res.status, q).toBe(400);
      expect(
        m.calls.filter(([t]) => t === 'sales_activities'),
        q
      ).toEqual([]);
    }
  });
});

describe('POST /api/v1/activities', () => {
  it("logs on a deal with the deal's customer", async () => {
    const res = await post({ ...body, deal_id: D });
    expect(res.status).toBe(201);
    expect(has('deals', 'eq', ['account_id', 'acct-1'])).toBe(true);
    const insert = m.calls.find(
      ([t, f]) => t === 'sales_activities' && f === 'insert'
    );
    expect(insert?.[2][0]).toMatchObject({
      account_id: 'acct-1',
      deal_id: D,
      contact_id: C,
      kind: 'call',
    });
    expect((await res.json()).data.logged_by).toBeNull();
  });

  it('refuses a deal or contact of another workspace', async () => {
    m.deal = null;
    expect((await post({ ...body, deal_id: D })).status).toBe(400);
    m.contact = null;
    expect((await post({ ...body, contact_id: C })).status).toBe(400);
    expect(
      m.calls.some(([t, f]) => t === 'sales_activities' && f === 'insert')
    ).toBe(false);
  });

  it("refuses a contact that is not the deal's customer", async () => {
    const res = await post({ ...body, deal_id: D, contact_id: C2 });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/not the contact/);
  });

  it('answers 400 when the database refuses the row', async () => {
    m.insertError = { code: '23503' };
    expect((await post({ ...body, contact_id: C })).status).toBe(400);
  });
});
