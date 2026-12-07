import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  role: 'agent' as string,
  contactVisible: true,
  sessionVisible: true as boolean,
  start: vi.fn(),
  stop: vi.fn(),
  refresh: vi.fn(),
  load: vi.fn(),
  save: vi.fn(),
  check: vi.fn(),
}));

const RANK: Record<string, number> = {
  bank_guest: 0,
  viewer: 1,
  agent: 2,
  team_leader: 3,
  admin: 4,
  owner: 5,
};

function rls() {
  const q: Record<string, unknown> = {};
  let table = '';
  q.from = (t: string) => ((table = t), q);
  for (const m of ['select', 'eq', 'order', 'limit']) q[m] = () => q;
  q.maybeSingle = async () => ({
    data:
      table === 'contacts'
        ? h.contactVisible
          ? { id: 'c' }
          : null
        : h.sessionVisible
          ? { id: S, account_id: 'acct-1', status: 'active' }
          : null,
    error: null,
  });
  q.then = (ok: (v: unknown) => unknown) => ok({ data: [], error: null });
  return q;
}

vi.mock('@/lib/auth/account', async (orig) => {
  const real = await orig<typeof import('@/lib/auth/account')>();
  const ctx = () => ({
    supabase: rls(),
    userId: 'u1',
    accountId: 'acct-1',
    role: h.role,
    salesRestricted: false,
  });
  return {
    ...real,
    getCurrentAccount: async () => ctx(),
    requireRole: async (min: string) => {
      if (RANK[h.role] < RANK[min]) throw new real.ForbiddenError('nope');
      return ctx();
    },
  };
});
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }));
vi.mock('@/lib/notetaker/sessions', async (orig) => ({
  ...(await orig<typeof import('@/lib/notetaker/sessions')>()),
  startSession: h.start,
  stopSession: h.stop,
  refreshSession: h.refresh,
}));
vi.mock('@/lib/notetaker/settings', async (orig) => ({
  ...(await orig<typeof import('@/lib/notetaker/settings')>()),
  loadNotetakerSettings: h.load,
  saveNotetakerSettings: h.save,
}));
vi.mock('@/lib/notetaker/vexa', async (orig) => ({
  ...(await orig<typeof import('@/lib/notetaker/vexa')>()),
  checkVexa: h.check,
}));

import { NotetakerError } from '@/lib/notetaker/sessions';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { VexaError } from '@/lib/notetaker/vexa';

import { POST as send } from './sessions/route';
import { POST as stop } from './sessions/[id]/stop/route';
import { POST as refresh } from './sessions/[id]/refresh/route';
import { GET as readSettings, PUT as writeSettings } from './settings/route';
import { POST as testSettings } from './settings/test/route';

const S = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const json = (body: unknown) =>
  new Request('http://x', { method: 'POST', body: JSON.stringify(body) });
const params = { params: Promise.resolve({ id: S }) };
const SAVED = {
  enabled: true,
  vexaUrl: 'https://vexa.example.com',
  apiKey: 'secret-key-123',
  botName: 'Notetaker',
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitForTests();
  h.role = 'agent';
  h.contactVisible = true;
  h.sessionVisible = true;
  h.start.mockResolvedValue({
    id: S,
    status: 'requested',
    transcript: null,
    notes: null,
  });
  h.load.mockResolvedValue(SAVED);
});

describe('POST /api/notetaker/sessions', () => {
  it('sends the note taker to a Meet link', async () => {
    const res = await send(
      json({
        meetingLink: 'https://meet.google.com/abc-defg-hij',
        title: ' Sales ',
      })
    );
    expect(res.status).toBe(201);
    expect(h.start).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'acct-1',
      userId: 'u1',
      code: 'abc-defg-hij',
      title: 'Sales',
      contactId: null,
    });
    expect(await res.json()).toEqual({
      session: { id: S, status: 'requested' },
    });
  });

  it('refuses something that is not a Meet link', async () => {
    const res = await send(json({ meetingLink: 'https://zoom.us/j/1' }));
    expect(res.status).toBe(400);
    expect(h.start).not.toHaveBeenCalled();
  });

  it('refuses a viewer', async () => {
    h.role = 'viewer';
    const res = await send(json({ meetingLink: 'abc-defg-hij' }));
    expect(res.status).toBe(403);
    expect(h.start).not.toHaveBeenCalled();
  });

  it('refuses a customer the caller cannot see, before any bot', async () => {
    h.contactVisible = false;
    const res = await send(json({ meetingLink: 'abc-defg-hij', contactId: C }));
    expect(res.status).toBe(400);
    expect(h.start).not.toHaveBeenCalled();
    h.contactVisible = true;
    await send(json({ meetingLink: 'abc-defg-hij', contactId: C }));
    expect(h.start.mock.calls[0][1].contactId).toBe(C);
  });

  it('words a session that could not start', async () => {
    h.start.mockRejectedValueOnce(new NotetakerError('not_set_up', 409));
    const res = await send(json({ meetingLink: 'abc-defg-hij' }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_set_up');
  });
});

describe('stop and refresh', () => {
  it('404 for a session the caller cannot read, before Vexa', async () => {
    h.sessionVisible = false;
    expect((await stop(new Request('http://x'), params)).status).toBe(404);
    expect((await refresh(new Request('http://x'), params)).status).toBe(404);
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it('stops and refreshes a visible one', async () => {
    h.stop.mockResolvedValue({ id: S, status: 'stopping' });
    h.refresh.mockResolvedValue({ id: S, status: 'completed' });
    expect((await stop(new Request('http://x'), params)).status).toBe(200);
    expect((await refresh(new Request('http://x'), params)).status).toBe(200);
  });

  it('answers 429 to a seventh refresh in a minute, before any work', async () => {
    h.refresh.mockResolvedValue({ id: S, status: 'completed' });
    for (let i = 0; i < 6; i++) {
      expect((await refresh(new Request('http://x'), params)).status).toBe(200);
    }
    expect(h.refresh).toHaveBeenCalledTimes(6);
    const res = await refresh(new Request('http://x'), params);
    expect(res.status).toBe(429);
    expect(h.refresh).toHaveBeenCalledTimes(6);
  });

  it('words a meeting whose bot someone else sent', async () => {
    h.start.mockRejectedValueOnce(new NotetakerError('already_taken', 409));
    const res = await send(json({ meetingLink: 'abc-defg-hij' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: 'already_taken',
      error:
        'A note taker is already in this meeting. The person who sent it, or an admin, has the notes.',
    });
  });
});

describe('settings', () => {
  it('only admins read or write them', async () => {
    expect((await readSettings()).status).toBe(403);
    expect((await writeSettings(json({ enabled: true }))).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('never answers with the key', async () => {
    h.role = 'admin';
    const res = await readSettings();
    const body = await res.json();
    expect(body.settings).toEqual({
      enabled: true,
      vexaUrl: 'https://vexa.example.com',
      hasKey: true,
      botName: 'Notetaker',
    });
    expect(JSON.stringify(body)).not.toContain('secret-key-123');
  });

  it('refuses a bad address and saves a good one', async () => {
    h.role = 'admin';
    const bad = await writeSettings(json({ vexaUrl: 'ftp://x' }));
    expect(bad.status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
    const ok = await writeSettings(
      json({
        enabled: true,
        vexaUrl: 'https://vexa.example.com/',
        apiKey: 'new-key-456',
      })
    );
    expect(ok.status).toBe(200);
    expect(h.save).toHaveBeenCalledWith(expect.anything(), 'acct-1', 'u1', {
      enabled: true,
      vexaUrl: 'https://vexa.example.com',
      apiKey: 'new-key-456',
    });
    expect(JSON.stringify(await ok.json())).not.toContain('new-key-456');
  });

  it('tests the connection and words a refused key', async () => {
    h.role = 'admin';
    h.check.mockResolvedValueOnce(undefined);
    expect(await (await testSettings()).json()).toEqual({ ok: true });
    h.check.mockRejectedValueOnce(new VexaError('unauthorized', 401));
    const res = await testSettings();
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('vexa_unauthorized');
  });
});
