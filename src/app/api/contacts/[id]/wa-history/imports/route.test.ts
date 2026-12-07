import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { STAGED_SIZE_MAX } from '@/lib/wa-history/http';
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
const PREFIX = `account-${ACCOUNT}/staging/${IMPORT}`;

let state: FakeState;
let role: AccountRole;

function call(body: unknown, id = CONTACT) {
  return POST(
    new Request(`http://app.test/api/contacts/${id}/wa-history/imports`, {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
}

function rpcCalls(name: string) {
  return state.calls.filter((c) => c.op === 'rpc' && c.table === name);
}

beforeEach(() => {
  state = fakeState();
  role = 'admin';
  state.results.contacts = {
    data: { id: CONTACT, account_id: ACCOUNT, phone: '+971 50 123 4567' },
  };
  state.rpc.wa_history_import_create = { data: IMPORT, error: null };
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
  vi.stubEnv('WA_EXTRACTOR_URL', 'https://extractor.example');
  vi.stubEnv('WA_EXTRACTOR_TOKEN', 'tok');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function upload(part: string) {
  const path = `${PREFIX}/${part}`;
  return { path, token: `token:${path}`, signedUrl: `https://s.test/${path}` };
}

describe('POST /api/contacts/[id]/wa-history/imports', () => {
  it('creates the import and signs an upload per declared part', async () => {
    const res = await call({
      source: 'android_crypt14',
      files: { backup: { size: 1000 }, key_file: { size: 158 } },
    });

    expect(res.status).toBe(201);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      importId: IMPORT,
      uploads: { backup: upload('backup'), key_file: upload('key_file') },
    });
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(state.calls[0]).toMatchObject({ client: 'rls', table: 'contacts' });
    expect(rpcCalls('wa_history_import_create')).toEqual([
      expect.objectContaining({
        client: 'admin',
        args: [
          {
            p_account: ACCOUNT,
            p_contact: CONTACT,
            p_user: USER,
            p_source: 'android_crypt14',
          },
        ],
      }),
    ]);
    expect(
      state.calls
        .filter((c) => c.op === 'createSignedUploadUrl')
        .map((c) => [c.table, ...c.args])
    ).toEqual([
      ['wa-history-staging', `${PREFIX}/backup`],
      ['wa-history-staging', `${PREFIX}/key_file`],
    ]);
  });

  it('signs every part for a plain import with a database and media', async () => {
    const res = await call({
      source: 'android_plain',
      files: {
        backup: { size: STAGED_SIZE_MAX.backup },
        wa_db: { size: STAGED_SIZE_MAX.wa_db },
        media: { size: STAGED_SIZE_MAX.media },
      },
    });
    expect(res.status).toBe(201);
    expect(Object.keys((await res.json()).uploads)).toEqual([
      'backup',
      'wa_db',
      'media',
    ]);
  });

  it.each([
    ['backup', STAGED_SIZE_MAX.backup + 1],
    ['key_file', 1025],
    ['wa_db', 256 * 1024 ** 2 + 1],
    ['media', 4 * 1024 ** 3 + 1],
  ])('refuses a %s of %d bytes as too_large', async (part, size) => {
    const files: Record<string, { size: number }> = {
      backup: { size: 10 },
      key_file: { size: 10 },
    };
    files[part] = { size };
    const res = await call({ source: 'android_crypt15', files });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'too_large' });
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('pins the limits to 1 GiB, 1 KiB, 256 MiB and 4 GiB', () => {
    expect(STAGED_SIZE_MAX).toEqual({
      backup: 1073741824,
      key_file: 1024,
      wa_db: 268435456,
      media: 4294967296,
    });
  });

  it.each([
    [
      'android_plain',
      { backup: { size: 1 }, key_file: { size: 1 } },
      'key_file_not_allowed',
    ],
    ['android_crypt12', { backup: { size: 1 } }, 'key_file_required'],
    ['android_crypt15', { key_file: { size: 1 } }, 'backup_required'],
    ['android_crypt15', { backup: { size: 0 } }, 'invalid_size'],
    [
      'android_crypt15',
      { backup: { size: 1 }, other: { size: 1 } },
      'invalid_files',
    ],
    ['ios', { backup: { size: 1 } }, 'invalid_source'],
  ])('refuses %s with %j as %s', async (source, files, code) => {
    const res = await call({ source, files });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: code });
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('is 400 for a body that is not JSON', async () => {
    const res = await call('{nope');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request' });
  });

  it('is 503 extractor_not_configured when the extractor is not set up', async () => {
    vi.stubEnv('WA_EXTRACTOR_URL', '');
    const res = await call({
      source: 'android_plain',
      files: { backup: { size: 1 } },
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'extractor_not_configured' });
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it.each([
    ['none', null],
    ['too few digits', '+1 234'],
    ['too many digits', '1234567890123456'],
  ])(
    'refuses a contact number with %s as no_phone before creating the import',
    async (_, phone) => {
      state.results.contacts = {
        data: { id: CONTACT, account_id: ACCOUNT, phone },
      };
      const res = await call({
        source: 'android_plain',
        files: { backup: { size: 1 } },
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'no_phone' });
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
      expect(rpcCalls('wa_history_import_create')).toEqual([]);
    }
  );

  it('is 409 import_running when another import is open', async () => {
    state.rpc.wa_history_import_create = {
      data: null,
      error: { code: 'ZWH01', hint: 'IMPORT_RUNNING', message: 'busy' },
    };
    const res = await call({
      source: 'android_plain',
      files: { backup: { size: 1 } },
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'import_running' });
    expect(state.calls.some((c) => c.op === 'createSignedUploadUrl')).toBe(
      false
    );
  });

  it('finishes the import as failed when an upload URL cannot be signed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    state.storage.createSignedUploadUrl = (path: string) =>
      path.endsWith('/key_file')
        ? { data: null, error: { message: 'down' } }
        : {
            data: { path, token: 't', signedUrl: `https://s.test/${path}` },
            error: null,
          };

    const res = await call({
      source: 'android_crypt14',
      files: { backup: { size: 1 }, key_file: { size: 1 } },
    });

    expect(res.status).toBe(500);
    // Closed with the queued-only cancel, never finish (which would also
    // fail a running import).
    expect(rpcCalls('wa_history_import_cancel')).toEqual([
      expect.objectContaining({
        client: 'admin',
        args: [{ p_import: IMPORT, p_error: 'storage_upload_failed' }],
      }),
    ]);
    expect(rpcCalls('wa_history_import_finish')).toEqual([]);
  });

  it.each(['team_leader', 'agent', 'viewer'] as const)(
    'refuses a %s (owner/admin only)',
    async (r) => {
      role = r;
      const res = await call({
        source: 'android_plain',
        files: { backup: { size: 1 } },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden' });
      expect(state.calls).toEqual([]);
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
    }
  );

  it.each(['owner', 'admin'] as const)('lets an %s through', async (r) => {
    role = r;
    const res = await call({
      source: 'android_plain',
      files: { backup: { size: 1 } },
    });
    expect(res.status).toBe(201);
  });

  it('never calls the stale sweep on the normal path', async () => {
    const res = await call({
      source: 'android_plain',
      files: { backup: { size: 1 } },
    });
    expect(res.status).toBe(201);
    expect(rpcCalls('wa_history_import_fail_stale')).toEqual([]);
    expect(rpcCalls('wa_history_import_create')).toHaveLength(1);
  });

  describe('a blocked create (ZWH01)', () => {
    const busy = {
      data: null,
      error: { code: 'ZWH01', hint: 'IMPORT_RUNNING', message: 'busy' },
    };
    const ok = { data: IMPORT, error: null };
    const body = { source: 'android_plain', files: { backup: { size: 1 } } };

    /** wa_history_import_create answers these in turn, the last repeating. */
    function createAnswers(...answers: unknown[]) {
      let i = 0;
      Object.defineProperty(state.rpc, 'wa_history_import_create', {
        get: () => answers[Math.min(i++, answers.length - 1)],
        configurable: true,
      });
    }

    it('sweeps the stale imports once, retries, and creates', async () => {
      createAnswers(busy, ok);
      const res = await call(body);
      expect(res.status).toBe(201);
      expect((await res.json()).importId).toBe(IMPORT);
      expect(rpcCalls('wa_history_import_fail_stale')).toHaveLength(1);
      expect(rpcCalls('wa_history_import_create')).toHaveLength(2);
      // sweep sits between the two attempts
      const order = state.calls
        .filter((c) => c.op === 'rpc')
        .map((c) => c.table);
      expect(order.slice(0, 3)).toEqual([
        'wa_history_import_create',
        'wa_history_import_fail_stale',
        'wa_history_import_create',
      ]);
    });

    it('is 409 import_running when the retry is blocked too, after one sweep', async () => {
      createAnswers(busy);
      const res = await call(body);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'import_running' });
      expect(rpcCalls('wa_history_import_fail_stale')).toHaveLength(1);
      expect(rpcCalls('wa_history_import_create')).toHaveLength(2);
    });

    it('answers the original 409 when the sweep fails, without a retry', async () => {
      createAnswers(busy, ok);
      state.rpc.wa_history_import_fail_stale = {
        data: null,
        error: { code: 'XX000', message: 'x' },
      };
      const res = await call(body);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'import_running' });
      expect(rpcCalls('wa_history_import_fail_stale')).toHaveLength(1);
      expect(rpcCalls('wa_history_import_create')).toHaveLength(1);
    });

    it('handles another refusal on the retry as it would the first', async () => {
      createAnswers(busy, {
        data: null,
        error: { code: '42501', message: 'no' },
      });
      const res = await call(body);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden' });
    });
  });

  it.each([
    ['hidden by RLS', null],
    ['in another account', { id: CONTACT, account_id: OTHER_ACCOUNT }],
  ])(
    'is 404 when the contact is %s, before any service-role call',
    async (_, row) => {
      state.results.contacts = { data: row, error: null };
      const res = await call({
        source: 'android_plain',
        files: { backup: { size: 1 } },
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
      expect(state.calls.every((c) => c.client === 'rls')).toBe(true);
    }
  );
});
