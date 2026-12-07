import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import {
  fakeClient,
  fakeState,
  type FakeState,
} from '@/lib/wa-history/test-db';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  supabaseAdmin: vi.fn(),
  runImport: vi.fn(),
  afterCallbacks: [] as Array<() => Promise<void> | void>,
  /** The start RPC calls seen when after() was called. */
  startsBeforeAfter: [] as number[],
  onAfter: (() => 0) as () => number,
}));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    after: (cb: () => Promise<void> | void) => {
      mocks.startsBeforeAfter.push(mocks.onAfter());
      mocks.afterCallbacks.push(cb);
    },
  };
});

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

vi.mock('@/lib/wa-history/run-import', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/wa-history/run-import')>();
  return { ...actual, runImport: mocks.runImport };
});

import { POST } from './route';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const IMPORT = '55555555-5555-4555-8555-555555555555';
const KEY = 'c0ffee11'.repeat(8);
const PHONE = '+971 50 123 4567';

let state: FakeState;
let role: AccountRole;

function call(body?: unknown, id = CONTACT, importId = IMPORT) {
  return POST(
    new Request(
      `http://app.test/api/contacts/${id}/wa-history/imports/${importId}/start`,
      {
        method: 'POST',
        body:
          body === undefined
            ? undefined
            : typeof body === 'string'
              ? body
              : JSON.stringify(body),
      }
    ),
    { params: Promise.resolve({ id, importId }) }
  );
}

function setup(
  source: string,
  staged: string[],
  opts: { status?: string; phone?: string | null } = {}
) {
  state.results.contacts = {
    data: {
      id: CONTACT,
      account_id: ACCOUNT,
      phone: opts.phone === undefined ? PHONE : opts.phone,
    },
    error: null,
  };
  state.results.wa_history_imports = {
    data: { id: IMPORT, status: opts.status ?? 'queued', source },
    error: null,
  };
  state.storage.list = { data: staged.map((name) => ({ name })), error: null };
}

function closeCalls() {
  return state.calls.filter(
    (c) => c.op === 'rpc' && c.table === 'wa_history_import_cancel'
  );
}

/** The queued import was closed as failed with `code`, through the RPC
 *  that ends only a still-queued import (never wa_history_import_finish,
 *  which would also fail a run a duplicate /start began). */
function expectClosed(code: string) {
  expect(closeCalls()).toEqual([
    expect.objectContaining({
      client: 'admin',
      args: [{ p_import: IMPORT, p_error: code }],
    }),
  ]);
  expect(
    state.calls.filter(
      (c) => c.op === 'rpc' && c.table === 'wa_history_import_finish'
    )
  ).toEqual([]);
}

function startCalls() {
  return state.calls.filter(
    (c) => c.op === 'rpc' && c.table === 'wa_history_import_start'
  );
}

async function runAfter() {
  for (const cb of mocks.afterCallbacks.splice(0)) await cb();
}

beforeEach(() => {
  state = fakeState();
  role = 'admin';
  mocks.afterCallbacks.length = 0;
  mocks.startsBeforeAfter.length = 0;
  mocks.onAfter = () => startCalls().length;
  mocks.runImport.mockReset();
  mocks.runImport.mockResolvedValue({ status: 'done', counts: {} });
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

describe('POST /api/contacts/[id]/wa-history/imports/[importId]/start', () => {
  it('starts the import, then runs it in after()', async () => {
    setup('android_crypt14', ['backup', 'key_file']);

    const res = await call();

    expect(res.status).toBe(202);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'running' });
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(state.calls[0]).toMatchObject({ client: 'rls', table: 'contacts' });
    expect(startCalls()).toEqual([
      expect.objectContaining({
        client: 'admin',
        args: [{ p_import: IMPORT }],
      }),
    ]);
    // wa_history_import_start ran before after() was handed the work.
    expect(mocks.startsBeforeAfter).toEqual([1]);
    expect(mocks.runImport).not.toHaveBeenCalled();

    await runAfter();

    expect(mocks.runImport).toHaveBeenCalledTimes(1);
    expect(mocks.runImport.mock.calls[0][0]).toMatchObject({
      accountId: ACCOUNT,
      contactId: CONTACT,
      importId: IMPORT,
      source: 'android_crypt14',
      phoneDigits: '971501234567',
      key: null,
      config: { url: 'https://extractor.example', token: 'tok' },
    });
  });

  it('never logs, stores or echoes a typed key; runImport gets it only as key', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (m) => vi.spyOn(console, m).mockImplementation(() => {})
    );
    setup('android_crypt15', ['backup']);
    const typed = KEY.toUpperCase();

    const res = await call({ key: typed });
    const text = await res.text();
    await runAfter();

    expect(res.status).toBe(202);
    const forms = [typed, KEY];
    for (const form of forms) {
      expect(text).not.toContain(form);
      expect(JSON.stringify(state.calls)).not.toContain(form);
      for (const spy of spies) {
        for (const args of spy.mock.calls)
          expect(
            args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
          ).not.toEqual(
            expect.arrayContaining([expect.stringContaining(form)])
          );
      }
    }
    // The run did log its outcome, so the spies were live.
    expect(spies[1].mock.calls.length).toBeGreaterThan(0);

    expect(mocks.runImport).toHaveBeenCalledTimes(1);
    const { key, admin, config, ...rest } = mocks.runImport.mock.calls[0][0];
    expect(key).toBe(KEY);
    expect(JSON.stringify({ rest, config })).not.toContain(KEY);
    expect(admin).toBeDefined();
  });

  it('does not echo a refused key either', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (m) => vi.spyOn(console, m).mockImplementation(() => {})
    );
    setup('android_crypt15', ['backup']);
    const bad = KEY.slice(1) + 'z';

    const res = await call({ key: bad });
    const text = await res.text();

    expect(JSON.parse(text)).toEqual({ error: 'bad_key' });
    expect(text).not.toContain(bad);
    for (const spy of spies)
      expect(JSON.stringify(spy.mock.calls)).not.toContain(bad);
  });

  it.each([
    ['63 hex', KEY.slice(1)],
    ['65 hex', `${KEY}0`],
    ['non-hex', `${KEY.slice(1)}g`],
  ])('refuses a crypt15 key of %s as bad_key', async (_, key) => {
    setup('android_crypt15', ['backup']);
    const res = await call({ key });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_key' });
    expect(startCalls()).toEqual([]);
    expectClosed('bad_key');
  });

  it('refuses a key that is not a string as bad_key', async () => {
    setup('android_crypt15', ['backup']);
    const res = await call({ key: 123 });
    expect(await res.json()).toEqual({ error: 'bad_key' });
  });

  it.each([
    [
      'crypt15 without a key file or a key',
      'android_crypt15',
      ['backup'],
      {},
      'key_required',
    ],
    [
      'crypt14 without a key file',
      'android_crypt14',
      ['backup'],
      {},
      'key_required',
    ],
    [
      'crypt15 with a key file and a key',
      'android_crypt15',
      ['backup', 'key_file'],
      { key: KEY },
      'key_not_allowed',
    ],
    [
      'crypt12 with a key',
      'android_crypt12',
      ['backup', 'key_file'],
      { key: KEY },
      'key_not_allowed',
    ],
    [
      'plain with a key',
      'android_plain',
      ['backup'],
      { key: KEY },
      'key_not_allowed',
    ],
    [
      'plain with a non-hex key',
      'android_plain',
      ['backup'],
      { key: 'x' },
      'key_not_allowed',
    ],
    ['no staged backup', 'android_plain', [], {}, 'backup_missing'],
  ])('refuses %s', async (_, source, staged, body, code) => {
    setup(source, staged);
    const res = await call(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: code });
    expect(startCalls()).toEqual([]);
    expect(mocks.afterCallbacks).toEqual([]);
    expectClosed(code);
  });

  it.each([
    ['backup', 1024 ** 3 + 1],
    ['key_file', 1025],
    ['wa_db', 256 * 1024 ** 2 + 1],
    ['media', 4 * 1024 ** 3 + 1],
  ])('refuses a staged %s over its limit as too_large', async (part, size) => {
    setup('android_crypt14', ['backup', 'key_file']);
    state.storage.list = {
      data: [
        ...['backup', 'key_file', 'wa_db', 'media']
          .filter((n) => n !== part)
          .map((name) => ({ name, metadata: { size: 1 } })),
        { name: part, metadata: { size } },
      ],
      error: null,
    };
    const res = await call();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'too_large' });
    expect(startCalls()).toEqual([]);
    expectClosed('too_large');
  });

  it('accepts staged parts exactly at their limits', async () => {
    setup('android_crypt14', ['backup', 'key_file']);
    state.storage.list = {
      data: [
        { name: 'backup', metadata: { size: 1024 ** 3 } },
        { name: 'key_file', metadata: { size: 1024 } },
      ],
      error: null,
    };
    const res = await call();
    expect(res.status).toBe(202);
    expect(closeCalls()).toEqual([]);
  });

  it('runs a crypt15 import with the staged key file and no typed key', async () => {
    setup('android_crypt15', ['backup', 'key_file']);
    const res = await call({});
    expect(res.status).toBe(202);
    await runAfter();
    expect(mocks.runImport.mock.calls[0][0].key).toBeNull();
  });

  it.each([
    ['none', null],
    ['too few digits', '+1 234'],
    ['too many digits', '1234567890123456'],
  ])('refuses a contact number with %s as no_phone', async (_, phone) => {
    setup('android_plain', ['backup'], { phone });
    const res = await call();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'no_phone' });
    expect(startCalls()).toEqual([]);
    expectClosed('no_phone');
  });

  it('is 409 not_queued for an import already started', async () => {
    setup('android_plain', ['backup'], { status: 'running' });
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_queued' });
    expect(startCalls()).toEqual([]);
    expect(closeCalls()).toEqual([]);
  });

  it('is 409 not_queued when the start RPC loses the race', async () => {
    setup('android_plain', ['backup']);
    state.rpc.wa_history_import_start = {
      data: null,
      error: { code: 'ZWH02', hint: 'NOT_QUEUED', message: 'x' },
    };
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_queued' });
    expect(mocks.afterCallbacks).toEqual([]);
    expect(closeCalls()).toEqual([]);
  });

  it('keeps its refusal when the close is refused (a duplicate /start began the run)', async () => {
    setup('android_plain', []);
    state.rpc.wa_history_import_cancel = {
      data: null,
      error: { code: 'ZWH02', hint: 'NOT_QUEUED', message: 'x' },
    };
    const res = await call();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'backup_missing' });
    expectClosed('backup_missing');
  });

  it('closes the import as staging_download_failed and answers 500 when the staging list fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setup('android_plain', ['backup']);
    state.storage.list = { data: null, error: { message: 'down' } };
    const res = await call();
    expect(res.status).toBe(500);
    expect(startCalls()).toEqual([]);
    expect(mocks.afterCallbacks).toEqual([]);
    expectClosed('staging_download_failed');
  });

  it('closes the import as internal and answers 500 when the start RPC fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setup('android_plain', ['backup']);
    state.rpc.wa_history_import_start = {
      data: null,
      error: { code: 'XX000', message: 'x' },
    };
    const res = await call();
    expect(res.status).toBe(500);
    expect(mocks.afterCallbacks).toEqual([]);
    expectClosed('internal');
  });

  it('closes the import as internal when something throws before the start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setup('android_plain', ['backup']);
    state.storage.list = () => {
      throw new Error('boom');
    };
    const res = await call();
    expect(res.status).toBe(500);
    expect(startCalls()).toEqual([]);
    expectClosed('internal');
  });

  it('is 404 import_not_found for an import of another contact or account', async () => {
    setup('android_plain', ['backup']);
    state.results.wa_history_imports = { data: null, error: null };
    const res = await call();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'import_not_found' });
    const reads = state.calls.filter((c) => c.table === 'wa_history_imports');
    expect(reads.map((c) => [c.op, ...c.args])).toEqual(
      expect.arrayContaining([
        ['eq', 'id', IMPORT],
        ['eq', 'account_id', ACCOUNT],
        ['eq', 'contact_id', CONTACT],
      ])
    );
  });

  it('is 503 extractor_not_configured when the extractor is not set up', async () => {
    setup('android_plain', ['backup']);
    vi.stubEnv('WA_EXTRACTOR_URL', '');
    const res = await call();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'extractor_not_configured' });
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it.each(['team_leader', 'agent', 'viewer'] as const)(
    'refuses a %s (owner/admin only)',
    async (r) => {
      role = r;
      setup('android_plain', ['backup']);
      const res = await call();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden' });
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
      expect(state.calls).toEqual([]);
    }
  );

  it.each(['owner', 'admin'] as const)('lets an %s through', async (r) => {
    role = r;
    setup('android_plain', ['backup']);
    expect((await call()).status).toBe(202);
  });

  it.each([
    ['hidden by RLS', null],
    [
      'in another account',
      { id: CONTACT, account_id: OTHER_ACCOUNT, phone: PHONE },
    ],
  ])(
    'is 404 when the contact is %s, before any service-role call',
    async (_, row) => {
      setup('android_crypt15', ['backup']);
      state.results.contacts = { data: row, error: null };
      const res = await call({ key: KEY });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
      expect(state.calls.every((c) => c.client === 'rls')).toBe(true);
      expect(mocks.runImport).not.toHaveBeenCalled();
    }
  );
});
