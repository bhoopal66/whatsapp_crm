import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { IMPORT_COLUMNS } from '@/lib/wa-history/http';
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

let state: FakeState;
let role: AccountRole;

function call(id = CONTACT) {
  return GET(new Request(`http://app.test/api/contacts/${id}/wa-history`), {
    params: Promise.resolve({ id }),
  });
}

beforeEach(() => {
  state = fakeState();
  role = 'viewer';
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
  vi.stubEnv('WA_EXTRACTOR_URL', 'https://extractor.example');
  vi.stubEnv('WA_EXTRACTOR_TOKEN', 'tok');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const IMPORTS = [
  { id: 'i2', status: 'done', created_at: '2026-12-02T00:00:00Z' },
  { id: 'i1', status: 'failed', created_at: '2026-12-01T00:00:00Z' },
];

describe('GET /api/contacts/[id]/wa-history', () => {
  it('lists the imports for a viewer through the caller RLS client', async () => {
    state.results.contacts = { data: { id: CONTACT, account_id: ACCOUNT } };
    state.results.wa_history_imports = { data: IMPORTS, error: null };

    const res = await call();

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      imports: IMPORTS,
      canImport: false,
      extractorConfigured: true,
    });
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    // The contact is read first, and everything goes through RLS.
    expect(state.calls[0]).toMatchObject({ table: 'contacts', op: 'select' });
    expect(state.calls.every((c) => c.client === 'rls')).toBe(true);
    const imports = state.calls.filter((c) => c.table === 'wa_history_imports');
    expect(imports.map((c) => [c.op, ...c.args])).toEqual([
      ['select', IMPORT_COLUMNS],
      ['eq', 'account_id', ACCOUNT],
      ['eq', 'contact_id', CONTACT],
      ['order', 'created_at', { ascending: false }],
      ['limit', 50],
    ]);
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('says an admin can import, and when the extractor is not configured', async () => {
    role = 'admin';
    vi.stubEnv('WA_EXTRACTOR_TOKEN', '');
    state.results.contacts = { data: { id: CONTACT, account_id: ACCOUNT } };
    state.results.wa_history_imports = { data: null, error: null };

    const res = await call();

    expect(await res.json()).toEqual({
      imports: [],
      canImport: true,
      extractorConfigured: false,
    });
  });

  it('refuses a bank guest (below viewer)', async () => {
    role = 'bank_guest';
    const res = await call();
    expect(res.status).toBe(403);
    expect(state.calls).toEqual([]);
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
      expect(state.calls.every((c) => c.table === 'contacts')).toBe(true);
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
    }
  );

  it('is 400 for an id that is not a uuid', async () => {
    const res = await call('not-a-uuid');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request' });
    expect(state.calls).toEqual([]);
  });
});
