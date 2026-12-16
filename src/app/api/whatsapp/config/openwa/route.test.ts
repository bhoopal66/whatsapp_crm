import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  gw: {
    createSession: vi.fn(),
    createScopedKey: vi.fn(),
    createWebhook: vi.fn(),
    startSession: vi.fn(),
    deleteSession: vi.fn(),
    revokeKey: vi.fn(),
    logoutSession: vi.fn(),
    findScopedKeyIds: vi.fn(),
    getSession: vi.fn(),
    getQr: vi.fn(),
  },
  /** The openwa row the `maybeSingle` read returns. */
  row: null as Record<string, unknown> | null,
  /** Rows left after a delete, for the primary promotion. */
  rest: [] as Record<string, unknown>[],
  inserts: [] as Record<string, unknown>[],
  updates: [] as Record<string, unknown>[],
  deletes: 0,
  insertError: null as { code: string; message: string } | null,
  siblings: 0,
  /** What the cross-workspace same-phone read answers. */
  samePhone: { data: [], error: null } as {
    data: Record<string, unknown>[] | null;
    error: { message: string } | null;
  },
  samePhoneReads: [] as unknown[][],
}));

/** A chainable, awaitable Supabase fake over `whatsapp_config`. */
function fakeDb() {
  return {
    from() {
      let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
      let payload: Record<string, unknown> = {};
      const b: Record<string, unknown> = {};
      for (const m of ['eq', 'is', 'order', 'select']) b[m] = () => b;
      b.insert = (p: Record<string, unknown>) => {
        op = 'insert';
        payload = p;
        h.inserts.push(p);
        return b;
      };
      b.update = (p: Record<string, unknown>) => {
        op = 'update';
        h.updates.push(p);
        return b;
      };
      b.delete = () => {
        op = 'delete';
        h.deletes += 1;
        return b;
      };
      b.single = async () =>
        h.insertError
          ? { data: null, error: h.insertError }
          : { data: { id: `cfg-${payload.is_primary}` }, error: null };
      b.maybeSingle = async () => ({ data: h.row, error: null });
      b.then = (resolve: (r: unknown) => unknown) =>
        resolve(
          op === 'select'
            ? { data: h.rest, count: h.siblings, error: null }
            : { data: null, error: null }
        );
      return b;
    },
  };
}

vi.mock('@/lib/whatsapp/personal-numbers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  personalNumbersAdmin: () => ({
    // The service role writes the row (322) and reads the same phone.
    from: () => {
      const b = fakeDb().from() as Record<string, unknown>;
      const then = b.then as (r: (v: unknown) => unknown) => unknown;
      let samePhone = false;
      for (const m of ['in', 'neq']) {
        b[m] = (...args: unknown[]) => {
          samePhone = true;
          h.samePhoneReads.push([m, ...args]);
          return b;
        };
      }
      b.then = (resolve: (r: unknown) => unknown) =>
        samePhone ? resolve(h.samePhone) : then(resolve);
      return b;
    },
  }),
}));

// The secrets come through the service role (migration 285).
vi.mock('@/lib/whatsapp/channel-secrets', () => ({
  withChannelSecrets: async (rows: Array<{ id: string }>) =>
    rows.map((r) => ({ access_token: 'enc:scoped', app_secret: null, ...r })),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    supabase: fakeDb(),
    accountId: 'acct-1',
    userId: 'user-1',
    role: 'admin',
  }),
  toErrorResponse: () => new Response(null, { status: 403 }),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.replace(/^enc:/, ''),
}));

// Real OpenWAError, env readers and key naming; gateway calls stubbed.
vi.mock('@/lib/whatsapp/openwa-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...h.gw,
}));

import { OpenWAError } from '@/lib/whatsapp/openwa-api';
import { POST } from './route';
import { DELETE } from './[configId]/route';
import { GET } from './[configId]/status/route';
import { OPENWA_NO_CODE } from '@/lib/whatsapp/openwa-connect';
import { resetOpenWAProbeCache } from '@/lib/whatsapp/openwa-number';
import { OPENWA_START_TRY_MS } from '@/lib/whatsapp/openwa-start';

function post(body: Record<string, unknown>) {
  return new Request('https://crm.test/api/whatsapp/config/openwa', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const params = { params: Promise.resolve({ configId: 'cfg-1' }) };

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('OPENWA_API_KEY', 'admin-key');
  vi.stubEnv('OPENWA_WEBHOOK_BASE_URL', 'http://host.docker.internal:3000');
  for (const fn of Object.values(h.gw)) fn.mockReset();
  h.gw.createSession.mockResolvedValue({ id: 'sess-1', status: 'created' });
  h.gw.createScopedKey.mockResolvedValue({ id: 'key-1', apiKey: 'scoped' });
  h.gw.createWebhook.mockResolvedValue({ id: 'wh-1' });
  h.gw.startSession.mockResolvedValue(undefined);
  h.gw.deleteSession.mockResolvedValue(undefined);
  h.gw.revokeKey.mockResolvedValue(undefined);
  h.gw.logoutSession.mockResolvedValue(undefined);
  h.gw.findScopedKeyIds.mockResolvedValue(['key-1']);
  h.row = null;
  h.rest = [];
  h.inserts = [];
  h.updates = [];
  h.deletes = 0;
  h.insertError = null;
  h.siblings = 0;
  h.samePhone = { data: [], error: null };
  h.samePhoneReads = [];
});

describe('POST /api/whatsapp/config/openwa', () => {
  it('answers openwa_not_configured without an admin key', async () => {
    vi.stubEnv('OPENWA_API_KEY', '');
    const res = await POST(post({ label: 'Sales' }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'openwa_not_configured' });
    expect(h.gw.createSession).not.toHaveBeenCalled();
  });

  it('provisions in order and saves the scoped key, never the admin key', async () => {
    const res = await POST(post({ label: 'Sales' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configId: 'cfg-true' });

    expect(h.gw.createScopedKey).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      sessionId: 'sess-1',
      timeoutMs: expect.any(Number),
    });
    const hook = h.gw.createWebhook.mock.calls[0][0];
    expect(hook.url).toBe(
      'http://host.docker.internal:3000/api/whatsapp/openwa/webhook'
    );
    expect(hook.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(h.gw.startSession).toHaveBeenCalledWith({
      apiKey: 'admin-key',
      sessionId: 'sess-1',
      timeoutMs: OPENWA_START_TRY_MS,
    });

    expect(h.inserts[0]).toMatchObject({
      account_id: 'acct-1',
      provider: 'openwa',
      label: 'Sales',
      is_primary: true,
      phone_number_id: 'sess-1',
      access_token: 'enc:scoped',
      verify_token: `enc:${hook.secret}`,
      status: 'disconnected',
    });
    expect(JSON.stringify(h.inserts)).not.toContain('admin-key');
  });

  it('is not the primary when the account already has a number', async () => {
    h.siblings = 1;
    await POST(post({ label: 'Second' }));
    expect(h.inserts[0].is_primary).toBe(false);
  });

  it('revokes the key and deletes the session when a later step fails', async () => {
    h.gw.startSession.mockRejectedValue(
      new OpenWAError('Maximum concurrent sessions reached (5)', 400)
    );
    const res = await POST(post({ label: 'Sales' }));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain('Maximum concurrent sessions');
    expect(h.gw.revokeKey).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      keyId: 'key-1',
      timeoutMs: expect.any(Number),
    });
    expect(h.gw.deleteSession).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      sessionId: 'sess-1',
      timeoutMs: expect.any(Number),
    });
    expect(h.inserts).toHaveLength(0);
  });

  it('says so when no session showed a code, and saves no number', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.gw.getSession.mockResolvedValue({ status: 'initializing', phone: null });
    h.gw.startSession.mockImplementation(async ({ timeoutMs }) => {
      vi.setSystemTime(Date.now() + timeoutMs);
      throw new OpenWAError('auth timeout', 504);
    });
    const res = await POST(post({ label: 'Sales' }));
    vi.useRealTimers();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: expect.stringMatching(/showed no code/),
      code: OPENWA_NO_CODE,
    });
    expect(h.inserts).toHaveLength(0);
    expect(h.gw.createSession.mock.calls.length).toBeGreaterThan(1);
    expect(h.gw.deleteSession).toHaveBeenCalledTimes(
      h.gw.createSession.mock.calls.length
    );
  });

  it('cleans up the gateway when the row cannot be saved', async () => {
    h.insertError = { code: '42501', message: 'denied' };
    const res = await POST(post({ label: 'Sales' }));
    expect(res.status).toBe(500);
    expect(h.gw.revokeKey).toHaveBeenCalled();
    expect(h.gw.deleteSession).toHaveBeenCalled();
  });

  it('revokes a key whose mint answer was lost, found by its name', async () => {
    // The mint may have succeeded at the gateway while its answer timed out.
    h.gw.createScopedKey.mockRejectedValue(new OpenWAError('timeout', 503));
    const res = await POST(post({ label: 'Sales' }));
    expect(res.status).toBe(502);
    expect(h.gw.findScopedKeyIds).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      sessionId: 'sess-1',
      timeoutMs: expect.any(Number),
    });
    expect(h.gw.revokeKey).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      keyId: 'key-1',
      timeoutMs: expect.any(Number),
    });
    expect(h.gw.deleteSession).toHaveBeenCalled();
    const body = await res.json();
    expect(body.error).not.toMatch(/may be left/);
    expect(body.leftover).toBeUndefined();
  });

  it('does not claim a clean gateway when the cleanup failed', async () => {
    h.insertError = { code: '42501', message: 'denied' };
    h.gw.deleteSession.mockRejectedValue(new OpenWAError('down', 503));
    const res = await POST(post({ label: 'Sales' }));
    const { error, leftover } = await res.json();
    expect(error).not.toMatch(/Nothing was left/);
    expect(error).toMatch(/may be left on the OpenWA gateway/);
    expect(leftover).toBe(true);
  });

  it('touches nothing to clean up when the session was never created', async () => {
    h.gw.createSession.mockRejectedValue(new OpenWAError('down', 503));
    const res = await POST(post({ label: 'Sales' }));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/not reachable/);
    expect(h.gw.deleteSession).not.toHaveBeenCalled();
    expect(h.gw.revokeKey).not.toHaveBeenCalled();
  });
});

describe('GET /api/whatsapp/config/openwa/[configId]/status', () => {
  beforeEach(() => {
    // Each case is a fresh gateway answer, not one inside the probe's
    // shared-read window.
    resetOpenWAProbeCache();
    h.row = {
      id: 'cfg-1',
      phone_number_id: 'sess-1',
      access_token: 'enc:scoped',
      waba_id: null,
      status: 'disconnected',
    };
  });

  it('404s a row outside the account (or not OpenWA)', async () => {
    h.row = null;
    const res = await GET(new Request('https://crm.test/x'), params);
    expect(res.status).toBe(404);
  });

  it('shares one gateway read between polls, but not with ?fresh=1 (the close-check)', async () => {
    h.gw.getSession.mockResolvedValue({ status: 'authenticating' });
    await GET(new Request('https://crm.test/x'), params);
    await GET(new Request('https://crm.test/x'), params);
    expect(h.gw.getSession).toHaveBeenCalledTimes(1);
    const res = await GET(new Request('https://crm.test/x?fresh=1'), params);
    expect(await res.json()).toEqual({ status: 'authenticating' });
    expect(h.gw.getSession).toHaveBeenCalledTimes(2);
  });

  it('returns the QR while waiting for a scan, asking with the scoped key', async () => {
    h.gw.getSession.mockResolvedValue({ status: 'qr_ready', phone: null });
    h.gw.getQr.mockResolvedValue({
      qrCode: 'data:image/png;base64,AAA',
      status: 'qr_ready',
    });
    const res = await GET(new Request('https://crm.test/x'), params);
    expect(await res.json()).toEqual({
      status: 'qr_ready',
      qrCode: 'data:image/png;base64,AAA',
    });
    expect(h.gw.getSession).toHaveBeenCalledWith({
      apiKey: 'scoped',
      sessionId: 'sess-1',
    });
    expect(h.updates).toHaveLength(0);
  });

  it('writes the number and connected once when ready', async () => {
    h.gw.getSession.mockResolvedValue({
      status: 'ready',
      phone: '971500000001',
    });
    const res = await GET(new Request('https://crm.test/x'), params);
    expect(await res.json()).toEqual({
      status: 'ready',
      phone: '971500000001',
    });
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatchObject({
      status: 'connected',
      waba_id: '971500000001',
    });

    h.updates = [];
    h.row = {
      ...h.row,
      status: 'connected',
      waba_id: '971500000001',
      connected_at: '2026-10-28T08:00:00Z',
    };
    await GET(new Request('https://crm.test/x'), params);
    expect(h.updates).toHaveLength(0);
  });

  describe('the same phone twice', () => {
    const clash = {
      id: 'cfg-9',
      account_id: 'acct-1',
      label: 'Company line',
      is_personal: false,
    };
    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      h.gw.getSession.mockResolvedValue({
        status: 'ready',
        phone: '971500000001',
      });
    });

    it('refuses a first link of a phone another number holds and removes it', async () => {
      h.samePhone = { data: [clash], error: null };
      const res = await GET(new Request('https://crm.test/x'), params);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; code: string };
      expect(body.code).toBe('phone_already_connected');
      expect(body.error).toContain('"Company line"');
      expect(h.gw.deleteSession).toHaveBeenCalled();
      expect(h.deletes).toBe(1);
      expect(h.updates).toHaveLength(0);
      // Both gateways that store the phone, every workspace, not this row.
      expect(h.samePhoneReads).toEqual([
        ['in', 'provider', ['whapi', 'openwa']],
        ['in', 'waba_id', ['971500000001', '+971500000001']],
        ['neq', 'id', 'cfg-1'],
      ]);
    });

    it('a row of another workspace that is not connected refuses nothing', async () => {
      for (const claim of [
        { status: 'disconnected', connected_at: null },
        { status: 'connected', connected_at: null },
        { status: 'disconnected', connected_at: '2026-01-01T00:00:00Z' },
      ]) {
        h.samePhone = {
          data: [{ ...clash, account_id: 'acct-2', ...claim }],
          error: null,
        };
        const res = await GET(
          new Request('https://crm.test/x?fresh=1'),
          params
        );
        expect(res.status).toBe(200);
        expect(h.gw.deleteSession).not.toHaveBeenCalled();
      }
    });

    it('names no label of another workspace', async () => {
      h.samePhone = {
        data: [
          {
            ...clash,
            account_id: 'acct-2',
            status: 'connected',
            connected_at: '2026-01-01T00:00:00Z',
          },
        ],
        error: null,
      };
      const res = await GET(new Request('https://crm.test/x'), params);
      const { error } = (await res.json()) as { error: string };
      expect(error).toContain('another workspace');
      expect(error).not.toContain('Company line');
    });

    it('a failed read stamps nothing and tears nothing down', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      h.samePhone = { data: null, error: { message: 'connection reset' } };
      const res = await GET(new Request('https://crm.test/x'), params);
      expect(res.status).toBe(503);
      expect(h.gw.deleteSession).not.toHaveBeenCalled();
      expect(h.deletes).toBe(0);
      expect(h.updates).toHaveLength(0);
    });

    it('never tears down a number that is already linked', async () => {
      h.row = {
        ...h.row,
        status: 'connected',
        waba_id: '971500000001',
        connected_at: '2026-10-28T08:00:00Z',
      };
      h.samePhone = { data: [clash], error: null };
      const res = await GET(new Request('https://crm.test/x'), params);
      expect(await res.json()).toMatchObject({ status: 'ready' });
      expect(h.deletes).toBe(0);
    });
  });

  it('leaves a number that went down to the sweep, still showing it live', async () => {
    // Linked before, marked down by the sweep since. Writing 'connected'
    // here would swallow the sweep's "connected again" alert.
    h.row = {
      ...h.row,
      status: 'disconnected',
      waba_id: '971500000001',
      connected_at: '2026-10-01T08:00:00Z',
    };
    h.gw.getSession.mockResolvedValue({
      status: 'ready',
      phone: '971500000001',
    });
    const res = await GET(new Request('https://crm.test/x'), params);
    expect(await res.json()).toEqual({
      status: 'ready',
      phone: '971500000001',
    });
    expect(h.updates).toHaveLength(0);
  });

  it('stores the phone alone after the first link when the session reports a different one', async () => {
    // A first link the health sweep stamped without a number, then a
    // re-link to another handset: both keep the number following the
    // phone, and neither touches the sweep-owned status.
    for (const waba_id of [null, '971500000001']) {
      resetOpenWAProbeCache(); // two separate scenarios, not one read window
      h.updates = [];
      h.row = {
        ...h.row,
        status: 'connected',
        waba_id,
        connected_at: '2026-10-01T08:00:00Z',
      };
      h.gw.getSession.mockResolvedValue({
        status: 'ready',
        phone: '971500000002',
      });
      await GET(new Request('https://crm.test/x'), params);
      expect(h.updates).toEqual([{ waba_id: '971500000002' }]);
    }
  });
});

describe('DELETE /api/whatsapp/config/openwa/[configId]', () => {
  it('logs out, deletes the session, revokes the key, then the row', async () => {
    h.row = { id: 'cfg-1', phone_number_id: 'sess-1' };
    h.rest = [{ id: 'cfg-2', is_primary: false }];
    const res = await DELETE(new Request('https://crm.test/x'), params);
    expect(res.status).toBe(200);
    expect(h.gw.logoutSession).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      sessionId: 'sess-1',
    });
    expect(h.gw.deleteSession).toHaveBeenCalled();
    expect(h.gw.revokeKey).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      keyId: 'key-1',
    });
    expect(h.deletes).toBe(1);
    // The remaining number becomes the primary.
    expect(h.updates).toEqual([{ is_primary: true }]);
    expect(await res.json()).toEqual({ ok: true, gatewayCleanup: 'complete' });
  });

  it('counts a never-started logout and an already-gone session as complete', async () => {
    h.row = { id: 'cfg-1', phone_number_id: 'sess-1' };
    h.gw.logoutSession.mockRejectedValue(new OpenWAError('not started', 400));
    h.gw.deleteSession.mockRejectedValue(new OpenWAError('gone', 404));
    const res = await DELETE(new Request('https://crm.test/x'), params);
    expect(await res.json()).toEqual({ ok: true, gatewayCleanup: 'complete' });
  });

  it('still removes the row when the gateway calls fail, and says so', async () => {
    h.row = { id: 'cfg-1', phone_number_id: 'sess-1' };
    h.gw.logoutSession.mockRejectedValue(new OpenWAError('down', 503));
    h.gw.deleteSession.mockRejectedValue(new OpenWAError('down', 503));
    h.gw.findScopedKeyIds.mockRejectedValue(new OpenWAError('down', 503));
    const res = await DELETE(new Request('https://crm.test/x'), params);
    expect(res.status).toBe(200);
    expect(h.deletes).toBe(1);
    expect(await res.json()).toEqual({
      ok: true,
      gatewayCleanup: 'incomplete',
    });
  });

  it('is incomplete when only a key revoke fails', async () => {
    h.row = { id: 'cfg-1', phone_number_id: 'sess-1' };
    h.gw.revokeKey.mockRejectedValue(new OpenWAError('down', 503));
    const res = await DELETE(new Request('https://crm.test/x'), params);
    expect((await res.json()).gatewayCleanup).toBe('incomplete');
    expect(h.deletes).toBe(1);
  });

  it('is incomplete without an admin key, the gateway left alone', async () => {
    vi.stubEnv('OPENWA_API_KEY', '');
    h.row = { id: 'cfg-1', phone_number_id: 'sess-1' };
    const res = await DELETE(new Request('https://crm.test/x'), params);
    expect((await res.json()).gatewayCleanup).toBe('incomplete');
    expect(h.gw.deleteSession).not.toHaveBeenCalled();
    expect(h.deletes).toBe(1);
  });

  it('is complete for a row that never had a session, the gateway left alone', async () => {
    for (const phone_number_id of ['', null]) {
      h.deletes = 0;
      h.row = { id: 'cfg-1', phone_number_id };
      const res = await DELETE(new Request('https://crm.test/x'), params);
      expect(await res.json()).toEqual({
        ok: true,
        gatewayCleanup: 'complete',
      });
      expect(h.gw.logoutSession).not.toHaveBeenCalled();
      expect(h.gw.deleteSession).not.toHaveBeenCalled();
      expect(h.deletes).toBe(1);
    }
  });

  it('is a no-op for a row it cannot see', async () => {
    const res = await DELETE(new Request('https://crm.test/x'), params);
    expect(res.status).toBe(200);
    expect(h.deletes).toBe(0);
    expect(h.gw.logoutSession).not.toHaveBeenCalled();
  });
});
