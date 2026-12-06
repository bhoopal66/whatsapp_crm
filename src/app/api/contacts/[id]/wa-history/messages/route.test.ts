import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import {
  fakeClient,
  fakeState,
  type FakeState,
} from '@/lib/wa-history/test-db';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  supabaseAdmin: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (err: unknown) => {
    const status = (err as { status?: number }).status ?? 500;
    return Response.json({ error: `status_${status}` }, { status });
  },
}));

vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: mocks.supabaseAdmin,
}));

import { GET } from './route';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const MSG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

let state: FakeState;
let role: AccountRole;

function call(query = '', id = CONTACT) {
  return GET(
    new Request(
      `http://app.test/api/contacts/${id}/wa-history/messages${query}`
    ),
    { params: Promise.resolve({ id }) }
  );
}

function rows(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `m${i}`,
    sent_at: `2026-12-01T00:00:${String(59 - (i % 60)).padStart(2, '0')}Z`,
    body: `message ${i}`,
  }));
}

/** The calls on the messages table, as [op, ...args]. */
function messageCalls() {
  return state.calls
    .filter((c) => c.table === 'wa_history_messages')
    .map((c) => [c.op, ...c.args]);
}

beforeEach(() => {
  state = fakeState();
  role = 'viewer';
  state.results.contacts = { data: { id: CONTACT, account_id: ACCOUNT } };
  mocks.supabaseAdmin.mockReset();
  mocks.supabaseAdmin.mockImplementation(() => fakeClient(state, 'admin'));
  mocks.requireRole.mockReset();
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min))
      throw Object.assign(new Error('forbidden'), { status: 403 });
    return {
      supabase: fakeClient(state, 'rls'),
      userId: USER,
      accountId: ACCOUNT,
      role,
    };
  });
});

describe('GET /api/contacts/[id]/wa-history/messages', () => {
  it('returns the newest page without raw, through the caller RLS client', async () => {
    const page = rows(3);
    state.results.wa_history_messages = { data: page, error: null };

    const res = await call();

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ messages: page, nextBefore: null });
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(state.calls[0]).toMatchObject({ table: 'contacts' });
    expect(state.calls.every((c) => c.client === 'rls')).toBe(true);

    const calls = messageCalls();
    const columns = (calls[0][1] as string).split(',').map((c) => c.trim());
    expect(calls[0][0]).toBe('select');
    expect(columns).not.toContain('raw');
    expect(columns).toEqual(expect.arrayContaining(['id', 'sent_at', 'body']));
    expect(calls.slice(1)).toEqual([
      ['eq', 'account_id', ACCOUNT],
      ['eq', 'contact_id', CONTACT],
      ['order', 'sent_at', { ascending: false }],
      ['order', 'id', { ascending: false }],
      ['limit', 51],
    ]);
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('gives nextBefore as <sent_at>|<id> of the last row when there is more', async () => {
    const page = rows(4);
    state.results.wa_history_messages = { data: page, error: null };

    const res = await call('?limit=3');

    const body = await res.json();
    expect(body.messages).toEqual(page.slice(0, 3));
    expect(body.nextBefore).toBe(`${page[2].sent_at}|${page[2].id}`);
    expect(messageCalls()).toContainEqual(['limit', 4]);
  });

  it.each([
    ['1', 2],
    ['200', 201],
  ])('accepts limit=%s', async (limit, asked) => {
    state.results.wa_history_messages = { data: [], error: null };
    const res = await call(`?limit=${limit}`);
    expect(res.status).toBe(200);
    expect(messageCalls()).toContainEqual(['limit', asked]);
  });

  it.each(['0', '201', '-1', '1.5', 'abc', ''])(
    'refuses limit=%j with 400 invalid_limit',
    async (limit) => {
      const res = await call(`?limit=${limit}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_limit' });
      expect(state.calls).toEqual([]);
    }
  );

  it('takes a bare ISO time as strictly older', async () => {
    state.results.wa_history_messages = { data: [], error: null };
    const at = '2026-12-01T10:00:00.000Z';

    const res = await call(`?before=${encodeURIComponent(at)}`);

    expect(res.status).toBe(200);
    const calls = messageCalls();
    expect(calls).toContainEqual(['lt', 'sent_at', at]);
    expect(calls.some((c) => c[0] === 'or')).toBe(false);
  });

  it('takes a <sent_at>|<id> cursor as a keyset condition', async () => {
    state.results.wa_history_messages = { data: [], error: null };
    const at = '2026-12-01T10:00:00+00:00';

    const res = await call(`?before=${encodeURIComponent(`${at}|${MSG_ID}`)}`);

    expect(res.status).toBe(200);
    expect(messageCalls()).toContainEqual([
      'or',
      `and(or(sent_at.lt."${at}",and(sent_at.eq."${at}",id.lt.${MSG_ID})))`,
    ]);
    expect(messageCalls().some((c) => c[0] === 'lt')).toBe(false);
  });

  it.each(['yesterday', `2026-12-01T10:00:00Z|not-a-uuid`, 'a|b|c'])(
    'refuses before=%j with 400 invalid_before',
    async (before) => {
      const res = await call(`?before=${encodeURIComponent(before)}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_before' });
    }
  );

  it('escapes q for the PostgREST or-filter', async () => {
    state.results.wa_history_messages = { data: [], error: null };
    const q = '50%_off, "x")\\';

    const res = await call(`?q=${encodeURIComponent(q)}`);

    expect(res.status).toBe(200);
    const v = String.raw`"%50\\%\\_off, \"x\")\\\\%"`;
    expect(messageCalls()).toContainEqual([
      'or',
      `and(or(body.ilike.${v},caption.ilike.${v}))`,
    ]);
  });

  it('puts q and the cursor in one or parameter', async () => {
    state.results.wa_history_messages = { data: [], error: null };
    const at = '2026-12-01T10:00:00Z';

    await call(`?q=hi&before=${encodeURIComponent(`${at}|${MSG_ID}`)}`);

    const ors = messageCalls().filter((c) => c[0] === 'or');
    expect(ors).toEqual([
      [
        'or',
        `and(or(body.ilike."%hi%",caption.ilike."%hi%"),or(sent_at.lt."${at}",and(sent_at.eq."${at}",id.lt.${MSG_ID})))`,
      ],
    ]);
  });

  it.each([
    ['hidden by RLS', null],
    ['in another account', { id: CONTACT, account_id: OTHER_ACCOUNT }],
  ])(
    'is 404 when the contact is %s, and reads nothing else',
    async (_, row) => {
      state.results.contacts = { data: row, error: null };

      const res = await call();

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expect(messageCalls()).toEqual([]);
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
    }
  );

  it('is 500 with no detail when the read fails', async () => {
    state.results.wa_history_messages = {
      data: null,
      error: { code: '57014', message: 'canceling statement' },
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('canceling');
  });
});
