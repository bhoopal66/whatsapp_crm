import { beforeEach, describe, expect, it, vi } from 'vitest';

// "Scan again" on a number whose gateway session can never show a code:
// another session takes its place under the same row.

const { gw, state } = vi.hoisted(() => ({
  gw: {
    createSession: vi.fn(),
    createScopedKey: vi.fn(),
    createWebhook: vi.fn(),
    startSession: vi.fn(),
    stopSession: vi.fn(),
    getSession: vi.fn(),
    deleteSession: vi.fn(),
    revokeKey: vi.fn(),
    findScopedKeyIds: vi.fn(),
  },
  state: { db: null as unknown },
}));
vi.mock('./openwa-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./openwa-api')>()),
  ...gw,
}));
vi.mock('./encryption', () => ({
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.replace(/^enc:/, ''),
}));
vi.mock('./personal-numbers', () => ({
  personalNumbersAdmin: () => state.db,
  promoteOldestToPrimary: async () => {},
}));

import {
  fakeClient,
  fakeDb,
  type FakeDb,
} from '@/app/api/staff-alerts/test-db';
import { OpenWAError } from './openwa-api';
import { OPENWA_NO_CODE } from './openwa-connect';
import {
  resetOpenWAProbeCache,
  startOpenWANumber,
  type OpenWARow,
} from './openwa-number';
import { OPENWA_START_BUDGET_MS, OPENWA_START_TRY_MS } from './openwa-start';
import { resetOpenWAScanRecords } from './openwa-wanted';

const saved = {
  id: 'cfg-1',
  account_id: 'acct-1',
  user_id: 'user-1',
  provider: 'openwa',
  label: 'Sales',
  is_primary: true,
  is_personal: false,
  phone_number_id: 'sess-old',
  access_token: 'enc:scoped-old',
  verify_token: 'enc:secret-old',
  waba_id: '971500000001',
  status: 'disconnected',
  connected_at: '2026-12-01T00:00:00Z',
};
const row = saved as unknown as OpenWARow;
let db: FakeDb;
const number = () => db.tables.whatsapp_config[0];

let t: number;
const now = () => t;
const timedOut = () => {
  const err = new OpenWAError('OpenWA request failed: timed out', 503);
  err.cause = new DOMException('timed out', 'TimeoutError');
  return err;
};
/** What the gateway says of each session; a start on one of `hung` shows nothing. */
let sessions: Record<string, { status: string; phone: string | null }>;
let hung: (sessionId: string) => boolean;
const press = () => startOpenWANumber('acct-1', row, { now });

beforeEach(() => {
  vi.stubEnv('OPENWA_API_KEY', 'admin-key');
  vi.stubEnv('OPENWA_WEBHOOK_BASE_URL', 'http://host.docker.internal:3000');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  resetOpenWAProbeCache();
  resetOpenWAScanRecords();
  db = fakeDb({ tables: { whatsapp_config: [{ ...saved }] } });
  state.db = fakeClient(db);
  t = 5_000_000;
  sessions = { 'sess-old': { status: 'disconnected', phone: null } };
  hung = (id) => id === 'sess-old';
  for (const fn of Object.values(gw)) fn.mockReset();
  let n = 0;
  gw.createSession.mockImplementation(async () => {
    const id = `sess-${++n}`;
    sessions[id] = { status: 'created', phone: null };
    return { id, status: 'created' };
  });
  gw.createScopedKey.mockImplementation(
    async ({ sessionId }: { sessionId: string }) => ({
      id: `key-of-${sessionId}`,
      apiKey: `scoped-${sessionId}`,
    })
  );
  gw.findScopedKeyIds.mockImplementation(
    async ({ sessionId }: { sessionId: string }) => [`key-of-${sessionId}`]
  );
  gw.getSession.mockImplementation(
    async ({ sessionId }: { sessionId: string }) => {
      const s = sessions[sessionId];
      if (!s) throw new OpenWAError('Session not found', 404);
      return { ...s };
    }
  );
  gw.startSession.mockImplementation(
    async (a: { sessionId: string; timeoutMs?: number }) => {
      if (!hung(a.sessionId)) {
        sessions[a.sessionId].status = 'qr_ready';
        return;
      }
      sessions[a.sessionId].status = 'initializing';
      t += a.timeoutMs ?? 60_000;
      throw timedOut();
    }
  );
  gw.deleteSession.mockImplementation(
    async ({ sessionId }: { sessionId: string }) => {
      delete sessions[sessionId];
    }
  );
});

describe('startOpenWANumber — a session that never shows a code', () => {
  it('puts a new session under the number and then removes the old one', async () => {
    let atDelete: unknown;
    const remove = gw.deleteSession.getMockImplementation()!;
    gw.deleteSession.mockImplementation(async (a: { sessionId: string }) => {
      atDelete = number().phone_number_id;
      return remove(a);
    });
    const res = await press();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: true, status: 'disconnected' });

    // The old session had one short try with the number's own key.
    expect(gw.startSession.mock.calls[0][0]).toEqual({
      apiKey: 'scoped-old',
      sessionId: 'sess-old',
      timeoutMs: OPENWA_START_TRY_MS,
    });
    // Only these three change: chats, routes and access hang on the row.
    expect(number()).toEqual({
      ...saved,
      phone_number_id: 'sess-1',
      access_token: 'enc:scoped-sess-1',
      verify_token: `enc:${gw.createWebhook.mock.calls[0][0].secret}`,
    });
    expect(Object.keys(sessions)).toEqual(['sess-1']);
    expect(atDelete).toBe('sess-1');
    expect(gw.revokeKey).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      keyId: 'key-of-sess-old',
    });
  });

  it('does not wait for a session that is hanging already', async () => {
    sessions['sess-old'].status = 'initializing';
    const res = await press();
    expect(await res.json()).toEqual({ started: true, status: 'initializing' });
    expect(number().phone_number_id).toBe('sess-1');
    expect(gw.startSession.mock.calls.map(([a]) => a.sessionId)).toEqual([
      'sess-1',
    ]);
  });

  it('replaces a waiting code whose restart hangs', async () => {
    sessions['sess-old'].status = 'qr_ready';
    gw.stopSession.mockImplementation(async () => {
      sessions['sess-old'].status = 'disconnected';
    });
    expect((await press()).status).toBe(200);
    expect(gw.stopSession).toHaveBeenCalledTimes(1);
    expect(number().phone_number_id).toBe('sess-1');

    // Its code is fresh: the next press restarts nothing.
    sessions['sess-1'].status = 'qr_ready';
    const again = await startOpenWANumber(
      'acct-1',
      number() as unknown as OpenWARow,
      { now }
    );
    expect(await again.json()).toEqual({ started: false, status: 'qr_ready' });
  });

  it.each(['disconnected', 'failed'])(
    'never replaces a %s session that holds a phone, and gives its start more time',
    async (status) => {
      sessions['sess-old'] = { status, phone: '971500000001' };
      const res = await press();
      expect(res.status).toBe(502);
      expect((await res.json()).code).toBeUndefined();
      expect(gw.startSession.mock.calls).toEqual([
        [{ apiKey: 'scoped-old', sessionId: 'sess-old' }],
      ]);
      expect(gw.createSession).not.toHaveBeenCalled();
      expect(gw.deleteSession).not.toHaveBeenCalled();
      expect(number()).toEqual(saved);
    }
  );

  it('leaves a starting session that holds a phone alone', async () => {
    sessions['sess-old'] = { status: 'initializing', phone: '971500000001' };
    expect(await (await press()).json()).toEqual({
      started: false,
      status: 'initializing',
    });
    expect(gw.createSession).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'ready', phone: '971500000001' },
    { status: 'authenticating', phone: null },
  ])(
    'keeps the old session when a phone got in meanwhile: %j',
    async (late) => {
      const create = gw.createWebhook;
      create.mockImplementation(async () => {
        sessions['sess-old'] = late;
      });
      expect((await press()).status).toBe(200);
      expect(number()).toEqual(saved);
      expect(sessions).toEqual({ 'sess-old': late });
      expect(gw.revokeKey.mock.calls).toEqual([
        [{ adminKey: 'admin-key', keyId: 'key-of-sess-1' }],
      ]);
    }
  );

  it('says so when no session shows a code, and leaves the number as it was', async () => {
    const began = t;
    hung = () => true;
    const res = await press();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: expect.stringMatching(/showed no code/),
      code: OPENWA_NO_CODE,
    });
    expect(t - began).toBe(OPENWA_START_BUDGET_MS);
    expect(number()).toEqual(saved);
    expect(Object.keys(sessions)).toEqual(['sess-old']);
  });

  it.each([
    { what: 'is gone', rows: [] },
    {
      what: 'has another session',
      rows: [{ ...saved, phone_number_id: 'sess-other' }],
    },
  ])(
    'removes the new session when the number $what by then',
    async ({ rows }) => {
      db.tables.whatsapp_config = rows.map((r) => ({ ...r }));
      expect((await press()).status).toBe(500);
      expect(db.tables.whatsapp_config).toEqual(rows);
      expect(Object.keys(sessions)).toEqual(['sess-old']);
    }
  );

  it('removes the new session when the old one cannot be read again', async () => {
    gw.getSession
      .mockResolvedValueOnce({ status: 'initializing', phone: null })
      .mockRejectedValueOnce(new OpenWAError('down', 503));
    expect((await press()).status).toBe(502);
    expect(number()).toEqual(saved);
    expect(Object.keys(sessions)).toEqual(['sess-old']);
  });

  describe('when the answer to the write is lost', () => {
    const loseAnswer = (written: boolean, alsoRead = false) => {
      const client = fakeClient(db);
      state.db = {
        from: (table: string) => {
          const query = client.from(table);
          const update = query.update.bind(query);
          query.update = (values) => {
            if (written) Object.assign(number(), values);
            const lost = { message: 'connection reset' };
            db.errors = {
              'whatsapp_config:update': lost,
              ...(alsoRead ? { 'whatsapp_config:select': lost } : {}),
            };
            return update(values);
          };
          return query;
        },
      };
    };

    it('goes by what the row says', async () => {
      loseAnswer(true);
      expect((await press()).status).toBe(200);
      expect(number().phone_number_id).toBe('sess-1');
      expect(Object.keys(sessions)).toEqual(['sess-1']);
    });

    it('drops the new session when the row still names the old one', async () => {
      loseAnswer(false);
      expect((await press()).status).toBe(500);
      expect(number()).toEqual(saved);
      expect(Object.keys(sessions)).toEqual(['sess-old']);
    });

    it('removes neither when the row cannot be read: it may name either', async () => {
      loseAnswer(true, true);
      expect((await press()).status).toBe(500);
      expect(Object.keys(sessions)).toEqual(['sess-old', 'sess-1']);
    });
  });

  it('opens one session for two presses at once', async () => {
    let shown!: () => void;
    gw.startSession.mockImplementation(
      (a: { sessionId: string; timeoutMs?: number }) => {
        if (a.sessionId === 'sess-old') {
          sessions['sess-old'].status = 'initializing';
          return Promise.reject(timedOut());
        }
        return new Promise<void>((resolve) => {
          shown = resolve;
        });
      }
    );
    const first = press();
    await vi.waitFor(() => expect(gw.startSession).toHaveBeenCalledTimes(2));
    const reads = gw.getSession.mock.calls.length;
    const second = press();
    await vi.waitFor(() =>
      expect(gw.getSession.mock.calls.length).toBeGreaterThan(reads)
    );
    // Let the second press reach its decision while the first still waits.
    await new Promise((resolve) => setTimeout(resolve, 0));
    shown();

    const answers = await Promise.all([first, second]);
    for (const res of answers) {
      expect((await res.json()).started).toBe(true);
    }
    expect(gw.createSession).toHaveBeenCalledTimes(1);
    expect(number().phone_number_id).toBe('sess-1');
  });
});
