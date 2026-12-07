import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import type { WaHistorySource } from '@/lib/wa-history/extractor-client';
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

function call(body: unknown, id = CONTACT, importId = IMPORT) {
  return POST(
    new Request(
      `http://app.test/api/contacts/${id}/wa-history/imports/${importId}/upload-token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }
    ),
    { params: Promise.resolve({ id, importId }) }
  );
}

function setup(
  status: string | null = 'queued',
  source: WaHistorySource = 'android_crypt15'
) {
  state.results.contacts = {
    data: { id: CONTACT, account_id: ACCOUNT },
    error: null,
  };
  state.results.wa_history_imports = {
    data: status === null ? null : { id: IMPORT, status, source },
    error: null,
  };
}

function signCalls() {
  return state.calls.filter((c) => c.op === 'createSignedUploadUrl');
}

function touchCalls() {
  return state.calls.filter((c) => c.table === 'wa_history_import_touch');
}

beforeEach(() => {
  state = fakeState();
  role = 'admin';
  state.storage.createSignedUploadUrl = (path: string) => ({
    data: { path, token: `token:${path}`, signedUrl: `https://s.test/${path}` },
    error: null,
  });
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

describe('POST /api/contacts/[id]/wa-history/imports/[importId]/upload-token', () => {
  it.each(['backup', 'key_file', 'wa_db', 'media'] as const)(
    'signs the %s staging path built from the import, whatever the client names',
    async (part) => {
      setup('queued');
      const res = await call({
        part,
        path: 'account-x/staging/elsewhere/backup',
        importId: 'other',
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const path = `account-${ACCOUNT}/staging/${IMPORT}/${part}`;
      expect(await res.json()).toEqual({ path, token: `token:${path}` });
      expect(signCalls()).toEqual([
        {
          client: 'admin',
          table: 'wa-history-staging',
          op: 'createSignedUploadUrl',
          args: [path],
        },
      ]);
      expect(state.calls[0]).toMatchObject({
        client: 'rls',
        table: 'contacts',
      });
      const reads = state.calls.filter((c) => c.table === 'wa_history_imports');
      expect(reads.every((c) => c.client === 'admin')).toBe(true);
      expect(reads.map((c) => [c.op, ...c.args])).toEqual(
        expect.arrayContaining([
          ['eq', 'id', IMPORT],
          ['eq', 'account_id', ACCOUNT],
          ['eq', 'contact_id', CONTACT],
        ])
      );
    }
  );

  it.each(['running', 'done', 'failed'])(
    'is 409 not_queued for a %s import and signs nothing',
    async (status) => {
      setup(status);
      const res = await call({ part: 'media' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'not_queued' });
      expect(signCalls()).toEqual([]);
    }
  );

  it('touches the import (service role) before signing', async () => {
    setup('queued');
    const res = await call({ part: 'media' });
    expect(res.status).toBe(200);
    expect(touchCalls()).toEqual([
      {
        client: 'admin',
        table: 'wa_history_import_touch',
        op: 'rpc',
        args: [{ p_import: IMPORT }],
      },
    ]);
    const order = state.calls
      .filter((c) => c.op === 'rpc' || c.op === 'createSignedUploadUrl')
      .map((c) => c.op);
    expect(order).toEqual(['rpc', 'createSignedUploadUrl']);
  });

  it('is 409 not_queued and signs nothing when the touch is refused', async () => {
    setup('queued');
    state.rpc.wa_history_import_touch = {
      data: null,
      error: { code: 'ZWH02' },
    };
    const res = await call({ part: 'media' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_queued' });
    expect(touchCalls()).toHaveLength(1);
    expect(signCalls()).toEqual([]);
  });

  it('is 400 invalid_part for a key file on an android_plain import, before any touch', async () => {
    setup('queued', 'android_plain');
    const res = await call({ part: 'key_file' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_part' });
    expect(touchCalls()).toEqual([]);
    expect(signCalls()).toEqual([]);
  });

  it.each(['backup', 'wa_db', 'media'] as const)(
    'signs %s on an android_plain import',
    async (part) => {
      setup('queued', 'android_plain');
      expect((await call({ part })).status).toBe(200);
      expect(signCalls()).toHaveLength(1);
    }
  );

  it('is 404 import_not_found for an import of another contact or account', async () => {
    setup(null);
    const res = await call({ part: 'media' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'import_not_found' });
    expect(signCalls()).toEqual([]);
  });

  it.each([
    ['an unknown part', { part: 'chat.json' }],
    ['a path instead of a part', { part: '../backup' }],
    ['no part', {}],
    ['a non-object body', [1]],
  ])('is 400 invalid_part for %s', async (_, body) => {
    setup('queued');
    const res = await call(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_part' });
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('is 400 invalid_request for a body that is not JSON', async () => {
    setup('queued');
    const res = await call('{nope');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request' });
  });

  it.each(['team_leader', 'agent', 'viewer', 'bank_guest'] as const)(
    'refuses a %s (owner/admin only)',
    async (r) => {
      role = r;
      setup('queued');
      const res = await call({ part: 'media' });
      expect(res.status).toBe(403);
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
      expect(state.calls).toEqual([]);
    }
  );

  it.each(['owner', 'admin'] as const)('lets an %s through', async (r) => {
    role = r;
    setup('queued');
    expect((await call({ part: 'media' })).status).toBe(200);
  });

  it.each([
    ['hidden by RLS', null],
    ['in another account', { id: CONTACT, account_id: OTHER_ACCOUNT }],
  ])(
    'is 404 when the contact is %s, before any service-role call',
    async (_, row) => {
      setup('queued');
      state.results.contacts = { data: row, error: null };
      const res = await call({ part: 'media' });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
      expect(state.calls.every((c) => c.client === 'rls')).toBe(true);
    }
  );

  it('answers 500 when the token cannot be signed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setup('queued');
    state.storage.createSignedUploadUrl = () => ({
      data: null,
      error: { message: 'down' },
    });
    const res = await call({ part: 'media' });
    expect(res.status).toBe(500);
  });

  it('is 400 for ids that are not uuids', async () => {
    const res = await call({ part: 'media' }, 'nope', IMPORT);
    expect(res.status).toBe(400);
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });
});
