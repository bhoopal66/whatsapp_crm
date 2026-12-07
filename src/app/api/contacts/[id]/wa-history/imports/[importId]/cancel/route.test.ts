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

import { POST } from './route';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const IMPORT = '55555555-5555-4555-8555-555555555555';

let state: FakeState;
let role: AccountRole;

function call(id = CONTACT, importId = IMPORT) {
  return POST(
    new Request(
      `http://app.test/api/contacts/${id}/wa-history/imports/${importId}/cancel`,
      { method: 'POST' }
    ),
    { params: Promise.resolve({ id, importId }) }
  );
}

function setup(status: string | null = 'queued') {
  state.results.contacts = {
    data: { id: CONTACT, account_id: ACCOUNT },
    error: null,
  };
  state.results.wa_history_imports = {
    data: status === null ? null : { id: IMPORT, status },
    error: null,
  };
}

function cancelCalls() {
  return state.calls.filter(
    (c) => c.op === 'rpc' && c.table === 'wa_history_import_cancel'
  );
}

/** finish also fails a RUNNING import: the cancel route must never call it. */
function finishCalls() {
  return state.calls.filter(
    (c) => c.op === 'rpc' && c.table === 'wa_history_import_finish'
  );
}

beforeEach(() => {
  state = fakeState();
  role = 'admin';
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

describe('POST /api/contacts/[id]/wa-history/imports/[importId]/cancel', () => {
  it('closes a queued import as failed with cancelled', async () => {
    setup('queued');

    const res = await call();

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'failed' });
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(state.calls[0]).toMatchObject({ client: 'rls', table: 'contacts' });
    const reads = state.calls.filter((c) => c.table === 'wa_history_imports');
    expect(reads.every((c) => c.client === 'admin')).toBe(true);
    expect(reads.map((c) => [c.op, ...c.args])).toEqual(
      expect.arrayContaining([
        ['eq', 'id', IMPORT],
        ['eq', 'account_id', ACCOUNT],
        ['eq', 'contact_id', CONTACT],
      ])
    );
    expect(cancelCalls()).toEqual([
      expect.objectContaining({
        client: 'admin',
        args: [{ p_import: IMPORT, p_error: 'cancelled' }],
      }),
    ]);
    expect(finishCalls()).toEqual([]);
  });

  it.each(['running', 'done', 'failed'])(
    'is 409 not_queued for a %s import and closes nothing',
    async (status) => {
      setup(status);
      const res = await call();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'not_queued' });
      expect(cancelCalls()).toEqual([]);
      expect(finishCalls()).toEqual([]);
    }
  );

  it('is 409 not_queued when the cancel RPC refuses (started meanwhile)', async () => {
    // Read as queued, then /start made it running before the cancel: the
    // RPC's own UPDATE refuses, and the run is left alone.
    setup('queued');
    state.rpc.wa_history_import_cancel = {
      data: null,
      error: { code: 'ZWH02', hint: 'NOT_QUEUED', message: 'x' },
    };
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_queued' });
    expect(cancelCalls()).toHaveLength(1);
    expect(finishCalls()).toEqual([]);
  });

  it('answers 500 when the cancel RPC fails otherwise', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setup('queued');
    state.rpc.wa_history_import_cancel = {
      data: null,
      error: { code: 'XX000', message: 'x' },
    };
    const res = await call();
    expect(res.status).toBe(500);
  });

  it('is 404 import_not_found for an import of another contact or account', async () => {
    setup(null);
    const res = await call();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'import_not_found' });
    expect(cancelCalls()).toEqual([]);
  });

  it.each(['team_leader', 'agent', 'viewer', 'bank_guest'] as const)(
    'refuses a %s (owner/admin only)',
    async (r) => {
      role = r;
      setup('queued');
      const res = await call();
      expect(res.status).toBe(403);
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
      expect(state.calls).toEqual([]);
    }
  );

  it('refuses a team leader with forbidden and calls no RPC', async () => {
    role = 'team_leader';
    setup('queued');
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
    expect(cancelCalls()).toEqual([]);
  });

  it.each(['owner', 'admin'] as const)('lets an %s through', async (r) => {
    role = r;
    setup('queued');
    expect((await call()).status).toBe(200);
  });

  it.each([
    ['hidden by RLS', null],
    ['in another account', { id: CONTACT, account_id: OTHER_ACCOUNT }],
  ])(
    'is 404 when the contact is %s, before any service-role call',
    async (_, row) => {
      setup('queued');
      state.results.contacts = { data: row, error: null };
      const res = await call();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
      expect(state.calls.every((c) => c.client === 'rls')).toBe(true);
    }
  );

  it('is 400 for ids that are not uuids', async () => {
    const res = await call('nope', IMPORT);
    expect(res.status).toBe(400);
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });
});
