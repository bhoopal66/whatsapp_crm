import { beforeEach, describe, expect, it, vi } from 'vitest';

// The number only the automatic messages to staff go out from (443):
// owners and admins scan it, one per workspace, and the [configId] routes
// reach nothing else.

const h = vi.hoisted(() => ({
  db: null as unknown as import('../test-db').FakeDb,
  requireRole: vi.fn(),
  gw: {
    createSession: vi.fn(),
    createScopedKey: vi.fn(),
    createWebhook: vi.fn(),
    startSession: vi.fn(),
    deleteSession: vi.fn(),
    revokeKey: vi.fn(),
    getSession: vi.fn(),
    getQr: vi.fn(),
  },
  teardown: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: h.requireRole,
}));
vi.mock('@/lib/whatsapp/personal-numbers', async (original) => {
  const { fakeClient } = await import('../test-db');
  return {
    ...(await original<typeof import('@/lib/whatsapp/personal-numbers')>()),
    personalNumbersAdmin: () => fakeClient(h.db),
  };
});
// The secrets come through the service role (migration 285).
vi.mock('@/lib/whatsapp/channel-secrets', () => ({
  withChannelSecrets: async (rows: object[]) =>
    rows.map((r) => ({ ...r, access_token: 'enc:scoped' })),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.replace(/^enc:/, ''),
}));
vi.mock('@/lib/whatsapp/openwa-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/openwa-api')>()),
  ...h.gw,
}));
vi.mock('@/lib/whatsapp/openwa-cleanup', () => ({
  teardownOpenWASession: h.teardown,
}));
vi.mock('@/lib/whatsapp/waiting-messages', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/waiting-messages')>()),
  waitingMessages: async () => 0,
}));

import { ForbiddenError } from '@/lib/auth/account';
import { resetOpenWAProbeCache } from '@/lib/whatsapp/openwa-number';
import { fakeDb } from '../test-db';
import { GET, PATCH, POST } from './route';
import { DELETE } from './[configId]/route';
import { POST as START } from './[configId]/start/route';
import { GET as STATUS } from './[configId]/status/route';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'auto-1',
  account_id: 'acc',
  user_id: 'boss',
  provider: 'openwa',
  label: ' Reminders ',
  phone_number_id: 'sess-1',
  waba_id: '+971 50 000 0001',
  status: 'connected',
  connected_at: '2026-12-16T08:00:00Z',
  is_primary: false,
  is_personal: false,
  automation_only: true,
  automation_fallback: false,
  note: null,
  ...over,
});
const company = row({ id: 'shared-1', automation_only: false });
const own = row({ id: 'own-1', automation_only: false, is_personal: true });
const elsewhere = row({ id: 'auto-2', account_id: 'other' });

const req = (method: string, body?: unknown, path = '') =>
  new Request(`https://crm.test/api/staff-alerts/number${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const at = (configId: string) => ({ params: Promise.resolve({ configId }) });
const numbers = (...rows: object[]) => {
  h.db.tables.whatsapp_config = rows.map((r) => ({ ...r }));
};

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('OPENWA_API_KEY', 'admin-key');
  vi.stubEnv('OPENWA_WEBHOOK_BASE_URL', 'http://host.docker.internal:3000');
  resetOpenWAProbeCache();
  h.db = fakeDb();
  h.requireRole
    .mockReset()
    .mockResolvedValue({ accountId: 'acc', userId: 'boss', role: 'admin' });
  for (const fn of Object.values(h.gw)) fn.mockReset();
  h.gw.createSession.mockResolvedValue({ id: 'sess-new', status: 'created' });
  h.gw.createScopedKey.mockResolvedValue({ id: 'key-1', apiKey: 'scoped' });
  h.gw.createWebhook.mockResolvedValue({ id: 'wh-1' });
  h.gw.getSession.mockResolvedValue({ status: 'qr_ready', phone: null });
  h.gw.getQr.mockResolvedValue({ qrCode: 'data:qr' });
  h.teardown.mockReset().mockResolvedValue(true);
});

describe('/api/staff-alerts/number', () => {
  it('refuses anyone but owners and admins on every route', async () => {
    numbers(row());
    h.requireRole.mockRejectedValue(new ForbiddenError('no'));
    const answers = await Promise.all([
      GET(),
      POST(req('POST', {})),
      PATCH(req('PATCH', { fallback: true })),
      DELETE(req('DELETE'), at('auto-1')),
      STATUS(req('GET'), at('auto-1')),
      START(req('POST'), at('auto-1')),
    ]);
    expect(answers.map((r) => r.status)).toEqual(Array(6).fill(403));
    expect(h.requireRole.mock.calls).toEqual(Array(6).fill(['admin']));
    expect(h.db.writes).toEqual([]);
    expect(h.gw.createSession).not.toHaveBeenCalled();
    expect(h.gw.getSession).not.toHaveBeenCalled();
  });

  it('GET answers null without one, whatever other numbers there are', async () => {
    numbers(company, own, elsewhere);
    expect(await (await GET()).json()).toEqual({
      configured: true,
      number: null,
    });
    vi.stubEnv('OPENWA_API_KEY', '');
    expect((await (await GET()).json()).configured).toBe(false);
  });

  it('GET answers the number, trimmed and in digits', async () => {
    numbers(company, row());
    expect((await (await GET()).json()).number).toEqual({
      id: 'auto-1',
      label: 'Reminders',
      phone: '971500000001',
      status: 'connected',
      linked: true,
      fallback: false,
      note: null,
    });
    numbers(
      row({ label: ' ', waba_id: null, connected_at: null, status: null })
    );
    expect((await (await GET()).json()).number).toMatchObject({
      label: null,
      phone: null,
      status: 'disconnected',
      linked: false,
    });
  });

  it('GET answers 500 when the read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.db.errors = { 'whatsapp_config:select': { code: '57014' } };
    const res = await GET();
    expect(res.status).toBe(500);
    expect(typeof (await res.json()).error).toBe('string');
  });

  it('POST saves a number nobody else can use', async () => {
    const res = await POST(req('POST', {}));
    expect(res.status).toBe(200);
    const [saved] = h.db.tables.whatsapp_config;
    expect(await res.json()).toEqual({ configId: saved.id });
    expect(saved).toMatchObject({
      account_id: 'acc',
      user_id: 'boss',
      provider: 'openwa',
      label: 'Automatic messages',
      automation_only: true,
      access_restricted: true,
      is_primary: false,
      phone_number_id: 'sess-new',
      access_token: 'enc:scoped',
      status: 'disconnected',
    });
    expect(saved).not.toHaveProperty('is_personal');
  });

  it('POST refuses a second one before the gateway is asked', async () => {
    numbers(row());
    const res = await POST(req('POST', { label: 'Two' }));
    expect(res.status).toBe(409);
    // The scan dialog shows `error` as it is: a sentence, not a code.
    expect(await res.json()).toEqual({
      error: expect.stringContaining('already has a number'),
      code: 'already_connected',
    });
    expect(h.gw.createSession).not.toHaveBeenCalled();
  });

  it('POST undoes the gateway side when another admin was first', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.db.errors = {
      'whatsapp_config:insert': {
        code: '23505',
        message: 'duplicate key: whatsapp_config_one_automation',
      },
    };
    const res = await POST(req('POST', {}));
    expect(res.status).toBe(409);
    // The scan dialog shows `error` as it is: a sentence, not a code.
    expect(await res.json()).toEqual({
      error: expect.stringContaining('already has a number'),
      code: 'already_connected',
    });
    expect(h.gw.revokeKey).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      keyId: 'key-1',
      timeoutMs: 30_000,
    });
    expect(h.gw.deleteSession).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      sessionId: 'sess-new',
      timeoutMs: 30_000,
    });

    h.gw.deleteSession.mockRejectedValueOnce(new Error('down'));
    const left = await POST(req('POST', {}));
    expect(left.status).toBe(409);
    expect(await left.json()).toEqual({
      error: expect.stringContaining('already has a number'),
      code: 'already_connected',
      leftover: true,
    });
  });

  it('POST answers 503 on a server without OpenWA', async () => {
    vi.stubEnv('OPENWA_API_KEY', '');
    const res = await POST(req('POST', {}));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'openwa_not_configured' });
  });

  it('PATCH saves the fallback on this number alone', async () => {
    numbers(company, row(), elsewhere);
    const res = await PATCH(req('PATCH', { fallback: true }));
    expect((await res.json()).number).toMatchObject({
      id: 'auto-1',
      fallback: true,
    });
    expect(
      h.db.tables.whatsapp_config.map((r) => r.automation_fallback)
    ).toEqual([false, true, false]);
  });

  it('PATCH saves the note alone, or both', async () => {
    numbers(company, row({ automation_fallback: true }), elsewhere);
    const res = await PATCH(req('PATCH', { note: '  Phone 7,  drawer ' }));
    expect((await res.json()).number).toMatchObject({
      note: 'Phone 7, drawer',
      fallback: true,
    });
    expect(h.db.tables.whatsapp_config.map((r) => r.note)).toEqual([
      null,
      'Phone 7, drawer',
      null,
    ]);
    const both = await PATCH(req('PATCH', { note: null, fallback: false }));
    expect((await both.json()).number).toMatchObject({
      note: null,
      fallback: false,
    });
  });

  it('PATCH refuses a note that is too long, and half a request', async () => {
    numbers(row());
    for (const body of [
      { note: 'x'.repeat(201) },
      { note: 'x'.repeat(201), fallback: true },
      { note: 'Phone 7', fallback: 'yes' },
    ]) {
      expect((await PATCH(req('PATCH', body))).status).toBe(400);
    }
    expect(h.db.writes).toEqual([]);
  });

  it('PATCH refuses a value that is no boolean, and 404s without one', async () => {
    numbers(row());
    for (const body of [{}, { fallback: 'yes' }, null]) {
      expect((await PATCH(req('PATCH', body))).status).toBe(400);
    }
    expect(h.db.writes).toEqual([]);
    numbers(company, elsewhere);
    expect((await PATCH(req('PATCH', { fallback: true }))).status).toBe(404);
  });
});

describe('/api/staff-alerts/number/[configId]', () => {
  it.each(['shared-1', 'own-1', 'auto-2', 'nobody'])(
    'answers 404 for %s, touching nothing',
    async (id) => {
      numbers(company, own, elsewhere, row());
      expect((await DELETE(req('DELETE'), at(id))).status).toBe(404);
      expect((await STATUS(req('GET'), at(id))).status).toBe(404);
      expect((await START(req('POST'), at(id))).status).toBe(404);
      expect(h.db.writes).toEqual([]);
      expect(h.teardown).not.toHaveBeenCalled();
      expect(h.gw.getSession).not.toHaveBeenCalled();
    }
  );

  it('reads, starts and removes this workspace’s own one', async () => {
    numbers({ ...company, is_primary: true }, row());
    const status = await STATUS(
      req('GET', undefined, '?fresh=1'),
      at('auto-1')
    );
    expect(await status.json()).toEqual({
      status: 'qr_ready',
      qrCode: 'data:qr',
    });
    h.gw.getSession.mockResolvedValue({ status: 'disconnected', phone: null });
    const start = await START(req('POST'), at('auto-1'));
    expect(await start.json()).toMatchObject({ started: true });
    const res = await DELETE(req('DELETE'), at('auto-1'));
    expect(await res.json()).toEqual({ ok: true, gatewayCleanup: 'complete' });
    expect(h.db.tables.whatsapp_config.map((r) => r.id)).toEqual(['shared-1']);
  });
});
