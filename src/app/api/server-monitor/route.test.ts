import { beforeEach, describe, expect, it, vi } from 'vitest';

const ALLOWED = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SESSION = '0b1c2d3e-0000-4000-8000-e4b7aa132cee';
const AT = 1_796_720_000_000;

const h = vi.hoisted(() => ({
  ctx: null as null | { accountId: string; userId: string },
  rows: {
    data: [] as unknown[] | null,
    error: null as null | { code?: string; message?: string },
  },
  calls: [] as [string, ...unknown[]][],
  readSnapshot: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => {
  class ForbiddenError extends Error {
    readonly status = 403;
  }
  const query: Record<string, unknown> = {};
  for (const k of ['from', 'select', 'eq', 'order']) {
    query[k] = (...args: unknown[]) => {
      h.calls.push([k, ...args]);
      return query;
    };
  }
  query.limit = async (...args: unknown[]) => {
    h.calls.push(['limit', ...args]);
    return h.rows;
  };
  return {
    requireRole: async (min: string) => {
      h.calls.push(['requireRole', min]);
      if (!h.ctx) throw new ForbiddenError('Forbidden');
      return { supabase: query, ...h.ctx };
    },
    toErrorResponse: (err: unknown) =>
      Response.json(
        {
          error:
            err instanceof ForbiddenError
              ? 'Forbidden'
              : 'Internal server error',
        },
        { status: err instanceof ForbiddenError ? 403 : 500 }
      ),
  };
});

vi.mock('@/lib/server-monitor/read-snapshot', () => ({
  readSnapshot: h.readSnapshot,
}));

import { RATE_LIMITS, __resetRateLimitForTests } from '@/lib/rate-limit';
import { DEFAULT_SNAPSHOT_FILE } from '@/lib/server-monitor/access';
import { NUMBER_COLUMNS } from '@/lib/server-monitor/view';
import { GET } from './route';

const snapshot = () => ({
  v: 1,
  at: AT,
  intervalMs: 15_000,
  host: {
    uptimeS: 10,
    cores: 2,
    load: [0.1, 0.2, 0.3],
    cpuPct: 3,
    memTotal: 1000,
    memAvailable: 500,
    swapTotal: 0,
    swapFree: 0,
  },
  volumes: [],
  services: [],
  gateway: {
    at: AT,
    service: null,
    sessions: [{ id: SESSION, mem: 700, procs: 11, tasks: 200, cpuPct: 1 }],
    otherMem: 5,
  },
  history: [],
});

const called = (name: string) => h.calls.filter((c) => c[0] === name);

beforeEach(() => {
  __resetRateLimitForTests();
  vi.unstubAllEnvs();
  vi.stubEnv('SERVER_MONITOR_ACCOUNT_IDS', ALLOWED);
  vi.stubEnv('SERVER_MONITOR_FILE', '');
  h.ctx = { accountId: ALLOWED, userId: 'user-1' };
  h.rows = { data: [], error: null };
  h.calls.length = 0;
  h.readSnapshot.mockReset();
  h.readSnapshot.mockResolvedValue(snapshot());
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('GET /api/server-monitor', () => {
  it('asks for the admin role before anything else', async () => {
    h.ctx = null;
    const res = await GET();
    expect(res.status).toBe(403);
    expect(called('requireRole')).toEqual([['requireRole', 'admin']]);
    expect(h.readSnapshot).not.toHaveBeenCalled();
    expect(called('from')).toEqual([]);
  });

  it('answers 404 to an admin of a workspace the server did not name, touching neither the file nor the database', async () => {
    h.ctx = { accountId: OTHER, userId: 'user-2' };
    const res = await GET();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_available' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.readSnapshot).not.toHaveBeenCalled();
    expect(called('from')).toEqual([]);
  });

  it('answers the same 404 to everyone when the server names no workspace', async () => {
    vi.stubEnv('SERVER_MONITOR_ACCOUNT_IDS', '');
    const res = await GET();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_available' });
    expect(h.readSnapshot).not.toHaveBeenCalled();
  });

  it('answers 503 when the collector has written nothing usable, without asking for the numbers', async () => {
    h.readSnapshot.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'no_snapshot' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.readSnapshot).toHaveBeenCalledWith(DEFAULT_SNAPSHOT_FILE);
    expect(called('from')).toEqual([]);
  });

  it('answers the view, with the workspace’s own numbers and no gateway id', async () => {
    h.rows = {
      data: [
        {
          id: 'cfg-1',
          label: 'Sales line',
          phone_number_id: SESSION,
          is_personal: false,
          user_id: 'user-1',
          status: 'connected',
        },
      ],
      error: null,
    };
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(SESSION);
    const body = JSON.parse(text);
    expect(body.gateway.numbers).toEqual([
      expect.objectContaining({
        configId: 'cfg-1',
        label: 'Sales line',
        running: true,
        mem: 700,
      }),
    ]);
    expect(body.gateway.others).toEqual({ count: 0, mem: 0 });
    expect(body.host.cores).toBe(2);
  });

  it('reads only the caller’s workspace, only OpenWA numbers, and no credential column', async () => {
    await GET();
    expect(called('from')).toEqual([['from', 'whatsapp_config']]);
    expect(called('select')).toEqual([['select', NUMBER_COLUMNS]]);
    expect(called('eq')).toEqual([
      ['eq', 'account_id', ALLOWED],
      ['eq', 'provider', 'openwa'],
    ]);
    expect(called('limit')).toEqual([['limit', 200]]);
  });

  it('reads the file the server names', async () => {
    vi.stubEnv('SERVER_MONITOR_FILE', '/srv/monitor/snap.json');
    await GET();
    expect(h.readSnapshot).toHaveBeenCalledWith('/srv/monitor/snap.json');
  });

  it('answers 500 with no detail when the numbers cannot be read, logging the code only', async () => {
    h.rows = {
      data: null,
      error: { code: '57014', message: 'canceling statement: SELECT secret' },
    };
    const res = await GET();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Failed to load WhatsApp numbers',
    });
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain('57014');
    expect(logged).not.toContain('secret');
  });

  it('does not count a caller of an unlisted workspace against the rate limit', async () => {
    h.ctx = { accountId: OTHER, userId: 'user-1' };
    for (let i = 0; i < RATE_LIMITS.serverMonitor.limit + 2; i++) {
      const res = await GET();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_available' });
    }
    // Had the limiter seen those calls, this person would now be held back.
    h.ctx = { accountId: ALLOWED, userId: 'user-1' };
    expect((await GET()).status).toBe(200);
  });

  it('limits how often one person can ask, after the two gates', async () => {
    for (let i = 0; i < RATE_LIMITS.serverMonitor.limit; i++) {
      expect((await GET()).status).toBe(200);
    }
    expect((await GET()).status).toBe(429);
    // Someone else is not held back by that person's polling.
    h.ctx = { accountId: ALLOWED, userId: 'user-3' };
    expect((await GET()).status).toBe(200);
  });
});
