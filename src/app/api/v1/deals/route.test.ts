// POST /api/v1/deals: needs deals:write; a chat lends its contact and
// agent; a pipeline is required only when there are several; the stage
// defaults to the first; a repeated Idempotency-Key answers 200 with the
// first deal (also when it wins a race), and the key is stored as
// api_ref (385).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  rows: {} as Record<string, unknown>,
  lists: {} as Record<string, unknown[]>,
  inserts: [] as Record<string, unknown>[],
  insertError: null as null | { code: string },
  existingByRef: null as null | { id: string },
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));
vi.mock('@/lib/api/v1/contacts', () => ({
  resolveAuditUserId: vi.fn(async () => 'audit-user'),
}));
vi.mock('@/lib/api/v1/deals', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/v1/deals')>()),
  readApiDeal: vi.fn(async (_db: unknown, _a: string, id: string) => ({
    row: { id },
    deal: { id },
  })),
}));

import { POST } from './route';

const CHAT = '44444444-4444-4444-8444-444444444444';
const CONTACT = '55555555-5555-4555-8555-555555555555';
const AGENT = '66666666-6666-4666-8666-666666666666';
const PIPE = '77777777-7777-4777-8777-777777777777';

function db() {
  return {
    from(table: string) {
      let byRef = false;
      const b: Record<string, unknown> = {};
      const chain = () => b;
      Object.assign(b, {
        select: chain,
        in: chain,
        is: chain,
        order: chain,
        limit: chain,
        eq: (col: string) => {
          if (col === 'api_ref') byRef = true;
          return b;
        },
        insert: (row: Record<string, unknown>) => {
          m.inserts.push(row);
          return b;
        },
        single: async () =>
          m.insertError
            ? { data: null, error: m.insertError }
            : { data: { id: 'new-deal' }, error: null },
        maybeSingle: async () => ({
          data:
            table === 'deals' && byRef
              ? m.existingByRef
              : (m.rows[table] ?? null),
          error: null,
        }),
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve({ data: m.lists[table] ?? [], error: null }).then(r),
      });
      return b;
    },
  };
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request('http://x/api/v1/deals', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.inserts = [];
  m.insertError = null;
  m.existingByRef = null;
  m.requireApiKey.mockResolvedValue({
    accountId: 'acct',
    createdBy: 'key-maker',
    supabase: db(),
  });
  m.rows = {
    conversations: { contact_id: CONTACT, assigned_agent_id: AGENT },
    contacts: { id: CONTACT },
    profiles: { id: 'prof-agent' },
    pipelines: { id: PIPE },
  };
  m.lists = {
    pipelines: [{ id: PIPE }],
    pipeline_stages: [{ id: 'first-stage' }],
  };
});

describe('POST /api/v1/deals', () => {
  it('asks for deals:write and takes the chat, the only pipeline and its first stage', async () => {
    const res = await post(
      { title: 'Acme', conversation_id: CHAT },
      { 'Idempotency-Key': 'k-1' }
    );
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'deals:write'
    );
    expect(res.status).toBe(201);
    expect(m.inserts[0]).toMatchObject({
      account_id: 'acct',
      title: 'Acme',
      pipeline_id: PIPE,
      stage_id: 'first-stage',
      contact_id: CONTACT,
      conversation_id: CHAT,
      assigned_to: 'prof-agent',
      user_id: 'key-maker',
      api_ref: 'key:k-1',
    });
  });

  it('answers 200 with the first deal for a repeated key, writing nothing', async () => {
    m.existingByRef = { id: 'old-deal' };
    const res = await post({ title: 'Acme' }, { 'Idempotency-Key': 'k-1' });
    expect(res.status).toBe(200);
    expect((await res.json()).data.id).toBe('old-deal');
    expect(m.inserts).toEqual([]);
  });

  it('answers the winner when the same key wins a race', async () => {
    m.insertError = { code: '23505' };
    let calls = 0;
    m.existingByRef = null;
    const spy = vi.fn(() => (calls++ === 0 ? null : { id: 'winner' }));
    Object.defineProperty(m, 'existingByRef', { get: spy, configurable: true });
    const res = await post({ title: 'Acme' }, { 'Idempotency-Key': 'k-1' });
    expect(res.status).toBe(200);
    expect((await res.json()).data.id).toBe('winner');
    Object.defineProperty(m, 'existingByRef', {
      value: null,
      writable: true,
      configurable: true,
    });
  });

  it("refuses a contact that is not the chat's, creating nothing", async () => {
    const OTHER = '77777777-7777-4777-8777-777777777777';
    const res = await post({
      title: 'x',
      conversation_id: CHAT,
      contact_id: OTHER,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({
      code: 'bad_request',
      message: "'contact_id' is not the contact of 'conversation_id'",
    });
    expect(m.inserts).toEqual([]);
    // The chat's own contact, named too, is fine.
    const same = await post({
      title: 'x',
      conversation_id: CHAT,
      contact_id: CONTACT,
    });
    expect(same.status).toBe(201);
    expect(m.inserts[0]).toMatchObject({
      contact_id: CONTACT,
      conversation_id: CHAT,
    });
  });

  it('needs a pipeline when there are several, and refuses unknown links', async () => {
    m.lists.pipelines = [{ id: 'a' }, { id: 'b' }];
    const res = await post({ title: 'Acme' });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/several pipelines/);
    m.rows.conversations = null;
    expect(
      (await post({ title: 'x', conversation_id: CHAT, pipeline_id: PIPE }))
        .status
    ).toBe(400);
    expect(m.inserts).toEqual([]);
  });

  it('refuses a named owner who is not active staff, but skips a chat agent who left', async () => {
    m.rows.profiles = null;
    expect((await post({ title: 'x', owner: AGENT })).status).toBe(400);
    expect(m.inserts).toEqual([]);
    const res = await post({ title: 'x', conversation_id: CHAT });
    expect(res.status).toBe(201);
    // Nobody assigned; the creator falls back to the audit user.
    expect(m.inserts[0]).toMatchObject({
      assigned_to: null,
      user_id: 'audit-user',
    });
  });
});
