import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const gw = vi.hoisted(() => ({
  logoutSession: vi.fn(),
  deleteSession: vi.fn(),
  findScopedKeyIds: vi.fn(),
  revokeKey: vi.fn(),
  getSession: vi.fn(),
  stopSession: vi.fn(),
  startSession: vi.fn(),
  listSessions: vi.fn(),
}));

const waiting = vi.hoisted(() => ({ count: 0 }));
vi.mock('./waiting-messages', () => ({
  waitingMessages: async () => waiting.count,
}));

// Real OpenWAError and env reader; gateway calls stubbed.
vi.mock('./openwa-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...gw,
}));

import { OpenWAError } from './openwa-api';
import {
  OPENWA_ABANDONED_AFTER_MS,
  OPENWA_PARK_AFTER_MS,
  parkIdleOpenWASessions,
  sweepAbandonedOpenWASessions,
} from './openwa-cleanup';
import {
  noteOpenWAStarted,
  openwaStartedAt,
  resetOpenWAScanRecords,
} from './openwa-wanted';

type Call = [string, unknown[]];

/** Records every chained call per query; answers by operation. */
function fakeAdmin(opts: {
  abandoned: Array<Record<string, unknown>>;
  rest?: Array<Record<string, unknown>>;
  /**
   * The parking sweep's rows (the only query using `.in`); each query
   * answers those whose `phone_number_id` it asked for.
   */
  idle?: Array<Record<string, unknown>>;
  /** The parking sweep's row query fails. */
  idleError?: boolean;
}) {
  const queries: Call[][] = [];
  const db = {
    from() {
      const calls: Call[] = [];
      queries.push(calls);
      const b: Record<string, unknown> = {};
      for (const m of [
        'select',
        'delete',
        'update',
        'eq',
        'is',
        'lt',
        'not',
        'in',
        'order',
        'limit',
      ]) {
        b[m] = (...args: unknown[]) => {
          calls.push([m, args]);
          return b;
        };
      }
      b.then = (resolve: (r: unknown) => unknown) => {
        const has = (m: string) => calls.some(([c]) => c === m);
        if (has('delete')) {
          const id = calls.find(
            ([m, a]) => m === 'eq' && a[0] === 'id'
          )?.[1][1];
          return resolve({ data: [{ id }], error: null });
        }
        if (has('update')) return resolve({ data: null, error: null });
        if (has('lt')) return resolve({ data: opts.abandoned, error: null });
        if (has('in')) {
          if (opts.idleError) {
            return resolve({ data: null, error: { message: 'boom' } });
          }
          const ids = calls.find(([m]) => m === 'in')?.[1][1] as unknown[];
          return resolve({
            data: (opts.idle ?? []).filter((r) =>
              ids.includes(r.phone_number_id)
            ),
            error: null,
          });
        }
        return resolve({ data: opts.rest ?? [], error: null });
      };
      return b;
    },
  } as unknown as SupabaseClient;
  const ofKind = (m: string) => queries.filter((q) => q.some(([c]) => c === m));
  return { db, queries, ofKind };
}

const NOW = new Date('2026-10-28T12:00:00Z');
const row = {
  id: 'cfg-1',
  account_id: 'acct-1',
  phone_number_id: 'sess-1',
};

describe('sweepAbandonedOpenWASessions', () => {
  beforeEach(() => {
    vi.stubEnv('OPENWA_API_KEY', 'admin-key');
    for (const fn of Object.values(gw)) fn.mockReset();
    gw.logoutSession.mockResolvedValue(undefined);
    gw.deleteSession.mockResolvedValue(undefined);
    gw.findScopedKeyIds.mockResolvedValue(['key-1']);
    gw.revokeKey.mockResolvedValue(undefined);
    gw.getSession.mockResolvedValue({ status: 'qr_ready', phone: null });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('lists only never-connected OpenWA rows older than 30 minutes', async () => {
    const { db, ofKind } = fakeAdmin({ abandoned: [] });
    await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    const [list] = ofKind('lt');
    expect(list).toEqual(
      expect.arrayContaining([
        ['eq', ['provider', 'openwa']],
        ['is', ['connected_at', null]],
        [
          'lt',
          [
            'created_at',
            new Date(NOW.getTime() - OPENWA_ABANDONED_AFTER_MS).toISOString(),
          ],
        ],
      ])
    );
    expect(OPENWA_ABANDONED_AFTER_MS).toBe(30 * 60_000);
  });

  it('tears the session down with the admin key, then deletes the row', async () => {
    const { db, ofKind } = fakeAdmin({ abandoned: [row] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary).toEqual({
      found: 1,
      removed: 1,
      failed: 0,
      linked: 0,
      kept: 0,
    });
    const target = { adminKey: 'admin-key', sessionId: 'sess-1' };
    expect(gw.logoutSession).toHaveBeenCalledWith(target);
    expect(gw.deleteSession).toHaveBeenCalledWith(target);
    expect(gw.findScopedKeyIds).toHaveBeenCalledWith(target);
    expect(gw.revokeKey).toHaveBeenCalledWith({
      adminKey: 'admin-key',
      keyId: 'key-1',
    });
    const [del] = ofKind('delete');
    // Still never connected at delete time: a late link keeps its row. So
    // does a number that "Scan again" gave another session meanwhile.
    expect(del).toEqual(
      expect.arrayContaining([
        ['eq', ['id', 'cfg-1']],
        ['eq', ['account_id', 'acct-1']],
        ['is', ['connected_at', null]],
        ['eq', ['phone_number_id', 'sess-1']],
      ])
    );
  });

  it('removes a row that never got a session without asking the gateway', async () => {
    const { db, ofKind } = fakeAdmin({
      abandoned: [{ ...row, phone_number_id: null }],
    });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary.removed).toBe(1);
    expect(gw.deleteSession).not.toHaveBeenCalled();
    expect(ofKind('delete')[0]).toContainEqual([
      'is',
      ['phone_number_id', null],
    ]);
  });

  it('keeps the row when the gateway cleanup did not finish', async () => {
    gw.deleteSession.mockRejectedValue(new OpenWAError('down', 503));
    const { db, ofKind } = fakeAdmin({ abandoned: [row] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary).toMatchObject({ found: 1, removed: 0, failed: 1 });
    expect(ofKind('delete')).toEqual([]);
  });

  it('keeps the row when a key could not be revoked', async () => {
    gw.revokeKey.mockRejectedValue(new OpenWAError('down', 503));
    const { db, ofKind } = fakeAdmin({ abandoned: [row] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary.failed).toBe(1);
    expect(ofKind('delete')).toEqual([]);
  });

  it('treats an already-gone session as cleaned up', async () => {
    gw.logoutSession.mockRejectedValue(new OpenWAError('not started', 400));
    gw.deleteSession.mockRejectedValue(new OpenWAError('gone', 404));
    const { db } = fakeAdmin({ abandoned: [row] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary.removed).toBe(1);
  });

  it('promotes the oldest remaining number when the abandoned one was primary', async () => {
    const { db, ofKind } = fakeAdmin({
      abandoned: [row],
      rest: [{ id: 'cfg-2', is_primary: false }],
    });
    await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    const [promote] = ofKind('update');
    expect(promote).toEqual(
      expect.arrayContaining([
        ['update', [{ is_primary: true }]],
        ['eq', ['id', 'cfg-2']],
      ])
    );
    // Never a personal number: 190 refuses one as the default.
    expect(ofKind('select').flat()).toContainEqual([
      'eq',
      ['is_personal', false],
    ]);
  });

  it('stamps a phone that linked after all instead of logging it out', async () => {
    gw.getSession.mockResolvedValue({ status: 'ready', phone: '971500000001' });
    const { db, ofKind } = fakeAdmin({ abandoned: [row] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary).toMatchObject({ found: 1, linked: 1, removed: 0 });
    expect(gw.getSession).toHaveBeenCalledWith({
      apiKey: 'admin-key',
      sessionId: 'sess-1',
    });
    expect(gw.logoutSession).not.toHaveBeenCalled();
    expect(gw.deleteSession).not.toHaveBeenCalled();
    expect(ofKind('delete')).toEqual([]);
    const [stamp] = ofKind('update');
    expect(stamp).toEqual(
      expect.arrayContaining([
        [
          'update',
          [
            {
              status: 'connected',
              connected_at: NOW.toISOString(),
              waba_id: '971500000001',
            },
          ],
        ],
        ['eq', ['id', 'cfg-1']],
        ['is', ['connected_at', null]],
      ])
    );
  });

  it('leaves a session mid-link, or one the gateway cannot report on, for the next sweep', async () => {
    for (const answer of [
      () => gw.getSession.mockResolvedValue({ status: 'authenticating' }),
      () => gw.getSession.mockRejectedValue(new OpenWAError('down', 503)),
    ]) {
      answer();
      gw.logoutSession.mockClear();
      gw.deleteSession.mockClear();
      const { db, ofKind } = fakeAdmin({ abandoned: [row] });
      const summary = await sweepAbandonedOpenWASessions(db, {
        now: () => NOW,
      });
      expect(summary).toMatchObject({ found: 1, kept: 1, removed: 0 });
      expect(gw.logoutSession).not.toHaveBeenCalled();
      expect(gw.deleteSession).not.toHaveBeenCalled();
      expect(ofKind('delete')).toEqual([]);
    }
  });

  it('never tears down a session whose state does not rule a link out', async () => {
    // A gateway restoring a saved login after a restart says
    // `initializing`; a linked phone reconnecting says `disconnected`.
    const young = { ...row, created_at: '2026-10-28T11:00:00Z' };
    for (const status of [
      'created',
      'initializing',
      'disconnected',
      'something_new',
    ]) {
      gw.getSession.mockResolvedValue({ status, phone: null });
      gw.logoutSession.mockClear();
      gw.deleteSession.mockClear();
      const { db, ofKind } = fakeAdmin({ abandoned: [young] });
      const summary = await sweepAbandonedOpenWASessions(db, {
        now: () => NOW,
      });
      expect(summary).toMatchObject({ found: 1, kept: 1, removed: 0 });
      expect(gw.logoutSession).not.toHaveBeenCalled();
      expect(gw.deleteSession).not.toHaveBeenCalled();
      expect(ofKind('delete')).toEqual([]);
    }
  });

  it('gives up on a session still unsure a day after connecting', async () => {
    gw.getSession.mockResolvedValue({ status: 'initializing', phone: null });
    const old = { ...row, created_at: '2026-10-27T11:00:00Z' };
    const { db, ofKind } = fakeAdmin({ abandoned: [old] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary).toMatchObject({ found: 1, removed: 1 });
    expect(gw.deleteSession).toHaveBeenCalled();
    expect(ofKind('delete')).toHaveLength(1);
  });

  it('tears down a definite not-linked session after 30 minutes', async () => {
    for (const status of ['qr_ready', 'failed', 'action_required']) {
      gw.getSession.mockResolvedValue({ status, phone: null });
      gw.deleteSession.mockClear();
      const young = { ...row, created_at: '2026-10-28T11:00:00Z' };
      const { db } = fakeAdmin({ abandoned: [young] });
      const summary = await sweepAbandonedOpenWASessions(db, {
        now: () => NOW,
      });
      expect(summary).toMatchObject({ found: 1, removed: 1 });
      expect(gw.deleteSession).toHaveBeenCalled();
    }
  });

  it('tears down a session the gateway no longer has (its key may remain)', async () => {
    gw.getSession.mockRejectedValue(
      new OpenWAError('gone', 404, { route: 'session' })
    );
    const { db } = fakeAdmin({ abandoned: [row] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary.removed).toBe(1);
    expect(gw.revokeKey).toHaveBeenCalled();
  });

  it('takes least recently touched rows first, and requeues one it keeps', async () => {
    gw.deleteSession.mockRejectedValue(new OpenWAError('down', 503));
    const { db, ofKind } = fakeAdmin({ abandoned: [row] });
    await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    const [list] = ofKind('lt');
    const orders = list.filter(([m]) => m === 'order').map(([, a]) => a[0]);
    expect(orders).toEqual(['updated_at', 'created_at']);
    const [requeue] = ofKind('update');
    expect(requeue).toEqual(
      expect.arrayContaining([
        ['eq', ['id', 'cfg-1']],
        ['is', ['connected_at', null]],
      ])
    );
    expect(requeue[0][0]).toBe('update');
    expect(Object.keys(requeue[0][1][0] as object)).toEqual(['updated_at']);
  });

  it('leaves a number with waiting customer messages alone, gateway included', async () => {
    waiting.count = 4;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, ofKind } = fakeAdmin({ abandoned: [row] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    waiting.count = 0;
    expect(summary).toMatchObject({ removed: 0, kept: 1 });
    expect(ofKind('delete')).toEqual([]);
    expect(gw.getSession).not.toHaveBeenCalled();
    expect(gw.deleteSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does nothing without the admin key', async () => {
    vi.stubEnv('OPENWA_API_KEY', '');
    const { db, queries } = fakeAdmin({ abandoned: [row] });
    const summary = await sweepAbandonedOpenWASessions(db, { now: () => NOW });
    expect(summary).toEqual({
      found: 0,
      removed: 0,
      failed: 0,
      linked: 0,
      kept: 0,
    });
    expect(queries).toEqual([]);
    expect(gw.deleteSession).not.toHaveBeenCalled();
  });
});

describe('parkIdleOpenWASessions', () => {
  const MIN = 60_000;
  const T = NOW.getTime();
  const at = (ms: number) => () => new Date(ms);
  /** A gateway session as `listSessions` / `getSession` map it. */
  const sess = (id: string, status: string, phone: string | null = null) => ({
    id,
    status,
    phone,
    pushName: null,
    restriction: null,
  });
  /** Session sess-n's row is cfg-n. */
  const rowFor = (n: number) => ({
    id: `cfg-${n}`,
    account_id: 'acct-1',
    phone_number_id: `sess-${n}`,
  });
  /** sess-1 seen waiting with no phone since 11 minutes ago, unless given. */
  const seen = (since = T - 11 * MIN, id = 'sess-1') => new Map([[id, since]]);
  /** The gateway lists these, and reads each the same just before a stop. */
  const gateway = (...sessions: ReturnType<typeof sess>[]) => {
    gw.listSessions.mockResolvedValue(sessions);
    gw.getSession.mockImplementation(
      async ({ sessionId }: { sessionId: string }) =>
        sessions.find((s) => s.id === sessionId)
    );
  };

  beforeEach(() => {
    vi.stubEnv('OPENWA_API_KEY', 'admin-key');
    for (const fn of Object.values(gw)) fn.mockReset();
    resetOpenWAScanRecords();
    gateway(sess('sess-1', 'qr_ready'));
    gw.stopSession.mockResolvedValue(undefined);
    gw.startSession.mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reads nothing without the admin key', async () => {
    vi.stubEnv('OPENWA_API_KEY', '');
    const { db, queries } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: seen(),
    });
    expect(summary).toEqual({ checked: 0, parked: 0, kept: 0, failed: 0 });
    expect(queries).toEqual([]);
    expect(gw.listSessions).not.toHaveBeenCalled();
    expect(gw.getSession).not.toHaveBeenCalled();
  });

  it('returns zeros and reads no database when the list fails', async () => {
    gw.listSessions.mockRejectedValue(new OpenWAError('down', 503));
    const seenSince = seen();
    const { db, queries } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 0, parked: 0, kept: 0, failed: 0 });
    expect(queries).toEqual([]);
    expect(gw.stopSession).not.toHaveBeenCalled();
    expect(seenSince.get('sess-1')).toBe(T - 11 * MIN);
    expect(console.warn).toHaveBeenCalled();
  });

  it('keeps a session on first sight, reads no database until one is due, and stops it 10 minutes later', async () => {
    const seenSince = new Map<string, number>();
    const { db, queries } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
    const first = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(first).toEqual({ checked: 1, parked: 0, kept: 1, failed: 0 });
    expect(seenSince.get('sess-1')).toBe(T);
    expect(gw.listSessions).toHaveBeenCalledWith({
      apiKey: 'admin-key',
      timeoutMs: 5_000,
    });
    await parkIdleOpenWASessions(db, {
      now: at(T + 9 * MIN),
      seenSince,
      wanted: new Map(),
    });
    expect(queries).toEqual([]);
    expect(gw.getSession).not.toHaveBeenCalled();
    expect(gw.stopSession).not.toHaveBeenCalled();
    const due = await parkIdleOpenWASessions(db, {
      now: at(T + 10 * MIN),
      seenSince,
      wanted: new Map(),
    });
    expect(due).toEqual({ checked: 1, parked: 1, kept: 0, failed: 0 });
    expect(queries).toHaveLength(1);
    expect(gw.stopSession).toHaveBeenCalledTimes(1);
  });

  it('stops a due qr_ready and a due initializing session with a row, after reading each again', async () => {
    gateway(sess('sess-1', 'qr_ready'), sess('sess-2', 'initializing'));
    const seenSince = new Map([
      ['sess-1', T - 11 * MIN],
      ['sess-2', T - 11 * MIN],
    ]);
    const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1), rowFor(2)] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 2, parked: 2, kept: 0, failed: 0 });
    for (const sessionId of ['sess-1', 'sess-2']) {
      expect(gw.getSession).toHaveBeenCalledWith({
        apiKey: 'admin-key',
        sessionId,
        timeoutMs: 5_000,
      });
      expect(gw.stopSession).toHaveBeenCalledWith({
        apiKey: 'admin-key',
        sessionId,
        timeoutMs: 10_000,
      });
    }
    // Each confirm read comes just before its own stop.
    const reads = gw.getSession.mock.invocationCallOrder;
    const stops = gw.stopSession.mock.invocationCallOrder;
    expect(reads[0]).toBeLessThan(stops[0]);
    expect(stops[0]).toBeLessThan(reads[1]);
    expect(reads[1]).toBeLessThan(stops[1]);
    expect(gw.startSession).not.toHaveBeenCalled();
    expect(seenSince.size).toBe(0);
  });

  it('keeps a session somebody asked for 5 minutes ago, and stops one asked for 11 minutes ago', async () => {
    for (const [askedAgo, parked] of [
      [5, 0],
      [11, 1],
    ] as const) {
      gw.stopSession.mockClear();
      const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
      const summary = await parkIdleOpenWASessions(db, {
        now: at(T),
        seenSince: seen(T - 20 * MIN),
        wanted: new Map([['cfg-1', T - askedAgo * MIN]]),
      });
      expect(summary).toEqual({
        checked: 1,
        parked,
        kept: 1 - parked,
        failed: 0,
      });
      expect(gw.stopSession).toHaveBeenCalledTimes(parked);
    }
  });

  it('never stops a listed session that holds a phone, and forgets its wait', async () => {
    for (const status of ['initializing', 'qr_ready']) {
      gateway(sess('sess-1', status, '971500000001'));
      const seenSince = seen();
      const { db, queries } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
      const summary = await parkIdleOpenWASessions(db, {
        now: at(T),
        seenSince,
        wanted: new Map(),
      });
      expect(summary).toEqual({ checked: 0, parked: 0, kept: 0, failed: 0 });
      expect(seenSince.has('sess-1')).toBe(false);
      expect(queries).toEqual([]);
    }
    expect(gw.stopSession).not.toHaveBeenCalled();
  });

  it('forgets the wait on authenticating or ready, keeps it on disconnected or failed, and stops none', async () => {
    for (const [status, waitKept] of [
      ['authenticating', false],
      ['ready', false],
      ['disconnected', true],
      ['failed', true],
    ] as const) {
      gateway(sess('sess-1', status));
      const seenSince = seen();
      const { db, queries } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
      await parkIdleOpenWASessions(db, {
        now: at(T),
        seenSince,
        wanted: new Map(),
      });
      // Linking ends the wait; the gap between two retries does not.
      expect(seenSince.has('sess-1')).toBe(waitKept);
      expect(queries).toEqual([]);
    }
    expect(gw.stopSession).not.toHaveBeenCalled();
    expect(gw.startSession).not.toHaveBeenCalled();
  });

  it('stops a start that keeps failing once, though it reads failed and disconnected between tries', async () => {
    const seenSince = new Map<string, number>();
    const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
    const tick = (status: string, ms: number) => {
      gateway(sess('sess-1', status));
      return parkIdleOpenWASessions(db, {
        now: at(ms),
        seenSince,
        wanted: new Map(),
      });
    };
    await tick('initializing', T);
    await tick('failed', T + 5 * MIN);
    expect(seenSince.get('sess-1')).toBe(T);
    await tick('disconnected', T + 10 * MIN);
    expect(gw.stopSession).not.toHaveBeenCalled();
    const summary = await tick('initializing', T + 15 * MIN);
    expect(summary).toEqual({ checked: 1, parked: 1, kept: 0, failed: 0 });
    expect(gw.stopSession).toHaveBeenCalledTimes(1);
  });

  it('keeps a due session with no once-linked disconnected row, its wait running on', async () => {
    gateway(sess('sess-1', 'qr_ready'), sess('sess-2', 'qr_ready'));
    const seenSince = new Map([
      ['sess-1', T - 11 * MIN],
      ['sess-2', T - 12 * MIN],
    ]);
    const { db, ofKind } = fakeAdmin({ abandoned: [], idle: [] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 2, parked: 0, kept: 2, failed: 0 });
    expect(gw.getSession).not.toHaveBeenCalled();
    expect(gw.stopSession).not.toHaveBeenCalled();
    expect(seenSince.get('sess-1')).toBe(T - 11 * MIN);
    expect(seenSince.get('sess-2')).toBe(T - 12 * MIN);
    expect(ofKind('in')).toEqual([
      [
        ['select', ['id, account_id, phone_number_id']],
        ['eq', ['provider', 'openwa']],
        ['not', ['connected_at', 'is', null]],
        ['eq', ['status', 'disconnected']],
        // Longest-waiting first.
        ['in', ['phone_number_id', ['sess-2', 'sess-1']]],
      ],
    ]);
    expect(OPENWA_PARK_AFTER_MS).toBe(10 * MIN);
  });

  it('reads the rows of due sessions 50 at a time', async () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      sess(`sess-${i + 1}`, 'qr_ready')
    );
    gateway(...many);
    const seenSince = new Map(many.map((s) => [s.id, T - 11 * MIN]));
    const { db, ofKind } = fakeAdmin({ abandoned: [], idle: [] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(summary).toMatchObject({ checked: 120, kept: 120 });
    expect(
      ofKind('in').map(
        (q) => (q.find(([m]) => m === 'in')?.[1][1] as string[]).length
      )
    ).toEqual([50, 50, 20]);
  });

  it('keeps every due session when the row query fails', async () => {
    const { db } = fakeAdmin({
      abandoned: [],
      idle: [rowFor(1)],
      idleError: true,
    });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: seen(),
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 1, parked: 0, kept: 1, failed: 0 });
    expect(gw.stopSession).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });

  it('does not stop a session the confirm read shows with a phone, ready or authenticating, and forgets its wait', async () => {
    for (const read of [
      sess('sess-1', 'qr_ready', '971500000001'),
      sess('sess-1', 'ready'),
      sess('sess-1', 'authenticating'),
    ]) {
      gw.listSessions.mockResolvedValue([sess('sess-1', 'qr_ready')]);
      gw.getSession.mockResolvedValue(read);
      const seenSince = seen();
      const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
      const summary = await parkIdleOpenWASessions(db, {
        now: at(T),
        seenSince,
        wanted: new Map(),
      });
      expect(summary).toEqual({ checked: 1, parked: 0, kept: 1, failed: 0 });
      expect(seenSince.has('sess-1')).toBe(false);
    }
    expect(gw.stopSession).not.toHaveBeenCalled();
  });

  it('does not stop a session whose confirm read fails', async () => {
    gw.getSession.mockRejectedValue(new OpenWAError('down', 503));
    const seenSince = seen();
    const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 1, parked: 0, kept: 1, failed: 0 });
    expect(gw.stopSession).not.toHaveBeenCalled();
    expect(seenSince.get('sess-1')).toBe(T - 11 * MIN);
  });

  it('stops at most 3 a tick, longest-waiting first, and the fourth at the next tick', async () => {
    const all = [1, 2, 3, 4].map((n) => sess(`sess-${n}`, 'qr_ready'));
    gateway(...all);
    // sess-1 has waited least, sess-4 longest.
    const seenSince = new Map(
      all.map((s, i) => [s.id, T - (11 + i) * MIN] as [string, number])
    );
    const { db } = fakeAdmin({
      abandoned: [],
      idle: [1, 2, 3, 4].map(rowFor),
    });
    const first = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(first).toEqual({ checked: 4, parked: 3, kept: 1, failed: 0 });
    expect(gw.stopSession.mock.calls.map(([a]) => a.sessionId)).toEqual([
      'sess-4',
      'sess-3',
      'sess-2',
    ]);
    // The stopped ones now read disconnected.
    gateway(
      sess('sess-1', 'qr_ready'),
      ...[2, 3, 4].map((n) => sess(`sess-${n}`, 'disconnected'))
    );
    const next = await parkIdleOpenWASessions(db, {
      now: at(T + 5 * MIN),
      seenSince,
      wanted: new Map(),
    });
    expect(next).toEqual({ checked: 1, parked: 1, kept: 0, failed: 0 });
    expect(gw.stopSession.mock.calls.at(-1)?.[0].sessionId).toBe('sess-1');
  });

  it('counts a failed stop, starts its wait again, goes on to the next number, and does not throw', async () => {
    gateway(sess('sess-1', 'qr_ready'), sess('sess-2', 'qr_ready'));
    gw.stopSession
      .mockRejectedValueOnce(new OpenWAError('down', 503))
      .mockResolvedValueOnce(undefined);
    const seenSince = new Map([
      ['sess-1', T - 12 * MIN],
      ['sess-2', T - 11 * MIN],
    ]);
    const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1), rowFor(2)] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 2, parked: 1, kept: 0, failed: 1 });
    expect(seenSince.get('sess-1')).toBe(T);
    expect(seenSince.has('sess-2')).toBe(false);
    expect(gw.startSession).not.toHaveBeenCalled();
  });

  for (const stop of ['succeeded', 'threw'] as const) {
    it(`starts the session again when Scan again arrives during a stop that ${stop}, and records the start`, async () => {
      const wanted = new Map<string, number>();
      gw.stopSession.mockImplementation(async () => {
        wanted.set('cfg-1', T + 1);
        if (stop === 'threw') throw new OpenWAError('timeout', 503);
      });
      gw.startSession.mockRejectedValue(
        new OpenWAError('Session is already starting', 400)
      );
      const seenSince = seen();
      const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
      const summary = await parkIdleOpenWASessions(db, {
        now: at(T),
        seenSince,
        wanted,
      });
      expect(gw.startSession).toHaveBeenCalledWith({
        apiKey: 'admin-key',
        sessionId: 'sess-1',
        timeoutMs: 20_000,
      });
      expect(openwaStartedAt('cfg-1')).toBe(T);
      expect(seenSince.has('sess-1')).toBe(false);
      expect(summary).toEqual({ checked: 1, parked: 0, kept: 1, failed: 0 });
      expect(console.error).not.toHaveBeenCalled();
    });
  }

  it('does not stop a session the read before the stop shows between two tries, and keeps its wait', async () => {
    for (const status of ['disconnected', 'failed']) {
      gw.listSessions.mockResolvedValue([sess('sess-1', 'initializing')]);
      gw.getSession.mockResolvedValue(sess('sess-1', status));
      const seenSince = seen();
      const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
      const summary = await parkIdleOpenWASessions(db, {
        now: at(T),
        seenSince,
        wanted: new Map(),
      });
      expect(summary).toEqual({ checked: 1, parked: 0, kept: 1, failed: 0 });
      expect(seenSince.get('sess-1')).toBe(T - 11 * MIN);
    }
    expect(gw.stopSession).not.toHaveBeenCalled();
  });

  it('reads at most 3 sessions again in a tick, whatever those reads answer', async () => {
    const ns = [1, 2, 3, 4];
    gw.listSessions.mockResolvedValue(
      ns.map((n) => sess(`sess-${n}`, 'qr_ready'))
    );
    gw.getSession.mockRejectedValue(new OpenWAError('down', 503));
    const seenSince = new Map(
      ns.map((n) => [`sess-${n}`, T - (20 - n) * MIN] as [string, number])
    );
    const { db } = fakeAdmin({ abandoned: [], idle: ns.map(rowFor) });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(gw.getSession).toHaveBeenCalledTimes(3);
    expect(gw.stopSession).not.toHaveBeenCalled();
    expect(summary).toEqual({ checked: 4, parked: 0, kept: 4, failed: 0 });
  });

  it('runs one sweep at a time: an overlapping call gets the running one', async () => {
    let answer: (sessions: ReturnType<typeof sess>[]) => void = () => {};
    gw.listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
    const deps = {
      now: at(T),
      seenSince: seen(),
      wanted: new Map<string, number>(),
    };
    const first = parkIdleOpenWASessions(db, deps);
    const second = parkIdleOpenWASessions(db, deps);
    answer([sess('sess-1', 'qr_ready')]);
    expect(await second).toBe(await first);
    expect(gw.listSessions).toHaveBeenCalledTimes(1);
    expect(gw.stopSession).toHaveBeenCalledTimes(1);
    // The sweep after it is a new one.
    await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: new Map(),
      wanted: new Map(),
    });
    expect(gw.listSessions).toHaveBeenCalledTimes(2);
  });

  it('does not put an older time over a start that Scan again recorded during the stop', async () => {
    const wanted = new Map<string, number>();
    gw.stopSession.mockImplementation(async () => {
      wanted.set('cfg-1', T + 1);
      noteOpenWAStarted('cfg-1', T + 5 * MIN);
    });
    const { db } = fakeAdmin({ abandoned: [], idle: [rowFor(1)] });
    await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: seen(),
      wanted,
    });
    expect(gw.startSession).toHaveBeenCalledTimes(1);
    expect(openwaStartedAt('cfg-1')).toBe(T + 5 * MIN);
  });

  it('forgets sessions gone from the list, but not when the list is full', async () => {
    gateway();
    const seenSince = seen(T - MIN, 'sess-gone');
    const { db } = fakeAdmin({ abandoned: [], idle: [] });
    await parkIdleOpenWASessions(db, { now: at(T), seenSince });
    expect(seenSince.size).toBe(0);

    gateway(...Array.from({ length: 1000 }, (_, i) => sess(`s-${i}`, 'ready')));
    const kept = seen(T - MIN, 'sess-gone');
    await parkIdleOpenWASessions(db, { now: at(T), seenSince: kept });
    expect(kept.get('sess-gone')).toBe(T - MIN);
  });

  it('logs our row id and account id, never a phone number or a session id', async () => {
    gateway(
      sess('sess-1', 'qr_ready'),
      sess('sess-2', 'qr_ready'),
      sess('sess-3', 'qr_ready'),
      sess('sess-9', 'ready', '971500000001')
    );
    const wanted = new Map<string, number>();
    gw.stopSession
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new OpenWAError('Session sess-2 not running', 409))
      .mockImplementationOnce(async () => {
        wanted.set('cfg-3', T + 1);
      });
    // The gateway's own words can quote the session id: never logged.
    gw.startSession.mockRejectedValue(
      new OpenWAError('Session sess-3 failed to start', 500)
    );
    const seenSince = new Map([
      ['sess-1', T - 13 * MIN],
      ['sess-2', T - 12 * MIN],
      ['sess-3', T - 11 * MIN],
    ]);
    const { db } = fakeAdmin({
      abandoned: [],
      idle: [1, 2, 3].map(rowFor),
    });
    await parkIdleOpenWASessions(db, { now: at(T), seenSince, wanted });
    const lines = [console.log, console.warn, console.error]
      .flatMap((fn) => vi.mocked(fn).mock.calls)
      .map((args) => args.join(' '));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('cfg-1 (account acct-1)');
    expect(lines.some((l) => l.includes('cfg-2 (account acct-1)'))).toBe(true);
    expect(lines.some((l) => l.includes('cfg-3 (account acct-1)'))).toBe(true);
    for (const line of lines) {
      expect(line).not.toMatch(/sess-|9715/);
    }
  });
});
