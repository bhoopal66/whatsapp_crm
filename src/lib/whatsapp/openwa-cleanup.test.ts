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

type Call = [string, unknown[]];

/** Records every chained call per query; answers by operation. */
function fakeAdmin(opts: {
  abandoned: Array<Record<string, unknown>>;
  rest?: Array<Record<string, unknown>>;
  /** The parking sweep's list (the only query using `.not`). */
  idle?: Array<Record<string, unknown>>;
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
        if (has('not')) return resolve({ data: opts.idle ?? [], error: null });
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
    // Still never connected at delete time: a late link keeps its row.
    expect(del).toEqual(
      expect.arrayContaining([
        ['eq', ['id', 'cfg-1']],
        ['eq', ['account_id', 'acct-1']],
        ['is', ['connected_at', null]],
      ])
    );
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
  /** Seen waiting with no phone since 11 minutes ago, unless given. */
  const seen = (since = T - 11 * MIN, id = 'cfg-1') => new Map([[id, since]]);

  beforeEach(() => {
    vi.stubEnv('OPENWA_API_KEY', 'admin-key');
    for (const fn of Object.values(gw)) fn.mockReset();
    gw.getSession.mockResolvedValue({ status: 'qr_ready', phone: null });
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

  it('lists only once-linked, disconnected OpenWA numbers, least recently touched first', async () => {
    const { db, ofKind } = fakeAdmin({ abandoned: [], idle: [] });
    await parkIdleOpenWASessions(db, { now: at(T), seenSince: new Map() });
    const [list] = ofKind('not');
    expect(list).toEqual(
      expect.arrayContaining([
        ['select', ['id, account_id, phone_number_id']],
        ['eq', ['provider', 'openwa']],
        ['not', ['connected_at', 'is', null]],
        ['eq', ['status', 'disconnected']],
        ['not', ['phone_number_id', 'is', null]],
        ['limit', [20]],
      ])
    );
    expect(list.find(([m]) => m === 'order')?.[1][0]).toBe('updated_at');
    expect(OPENWA_PARK_AFTER_MS).toBe(10 * MIN);
  });

  it('stops a qr_ready session with no phone, seen 10+ minutes and not wanted', async () => {
    const seenSince = seen();
    const { db } = fakeAdmin({ abandoned: [], idle: [row] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 1, parked: 1, kept: 0, failed: 0 });
    expect(gw.getSession).toHaveBeenCalledWith({
      apiKey: 'admin-key',
      sessionId: 'sess-1',
      timeoutMs: 5_000,
    });
    expect(gw.stopSession).toHaveBeenCalledWith({
      apiKey: 'admin-key',
      sessionId: 'sess-1',
      timeoutMs: 10_000,
    });
    expect(gw.startSession).not.toHaveBeenCalled();
    expect(seenSince.has('cfg-1')).toBe(false);
  });

  it('stops an initializing session with no phone under the same rules', async () => {
    gw.getSession.mockResolvedValue({ status: 'initializing', phone: null });
    const { db } = fakeAdmin({ abandoned: [], idle: [row] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: seen(),
      wanted: new Map(),
    });
    expect(summary.parked).toBe(1);
    expect(gw.stopSession).toHaveBeenCalledTimes(1);
  });

  it('keeps a session on first sight, and stops it 10 minutes later', async () => {
    const seenSince = new Map<string, number>();
    const { db } = fakeAdmin({ abandoned: [], idle: [row] });
    const first = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(first).toEqual({ checked: 1, parked: 0, kept: 1, failed: 0 });
    expect(seenSince.get('cfg-1')).toBe(T);
    await parkIdleOpenWASessions(db, {
      now: at(T + 9 * MIN),
      seenSince,
      wanted: new Map(),
    });
    expect(gw.stopSession).not.toHaveBeenCalled();
    await parkIdleOpenWASessions(db, {
      now: at(T + 10 * MIN),
      seenSince,
      wanted: new Map(),
    });
    expect(gw.stopSession).toHaveBeenCalledTimes(1);
  });

  it('keeps a session somebody pressed Scan again for 5 minutes ago', async () => {
    const { db } = fakeAdmin({ abandoned: [], idle: [row] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: seen(),
      wanted: new Map([['cfg-1', T - 5 * MIN]]),
    });
    expect(summary).toMatchObject({ parked: 0, kept: 1 });
    expect(gw.stopSession).not.toHaveBeenCalled();
  });

  it('never stops a session that holds a phone, whatever its state', async () => {
    for (const status of ['initializing', 'qr_ready']) {
      gw.getSession.mockResolvedValue({ status, phone: '971500000001' });
      const seenSince = seen();
      const { db } = fakeAdmin({ abandoned: [], idle: [row] });
      const summary = await parkIdleOpenWASessions(db, {
        now: at(T),
        seenSince,
        wanted: new Map(),
      });
      expect(summary).toMatchObject({ parked: 0, kept: 1 });
      expect(seenSince.has('cfg-1')).toBe(false);
    }
    expect(gw.stopSession).not.toHaveBeenCalled();
  });

  it('never stops authenticating or ready, and leaves disconnected and failed alone', async () => {
    for (const [status, waitKept] of [
      ['authenticating', false],
      ['ready', false],
      ['disconnected', true],
      ['failed', true],
    ] as const) {
      gw.getSession.mockResolvedValue({ status, phone: null });
      const seenSince = seen();
      const { db } = fakeAdmin({ abandoned: [], idle: [row] });
      await parkIdleOpenWASessions(db, {
        now: at(T),
        seenSince,
        wanted: new Map(),
      });
      // Linking ends the wait; the gap between two retries does not.
      expect(seenSince.has('cfg-1')).toBe(waitKept);
    }
    expect(gw.stopSession).not.toHaveBeenCalled();
    expect(gw.startSession).not.toHaveBeenCalled();
  });

  it('stops a start that keeps failing, though it reads failed between two tries', async () => {
    const seenSince = new Map<string, number>();
    const { db } = fakeAdmin({ abandoned: [], idle: [row] });
    const tick = (status: string, ms: number) => {
      gw.getSession.mockResolvedValue({ status, phone: null });
      return parkIdleOpenWASessions(db, {
        now: at(ms),
        seenSince,
        wanted: new Map(),
      });
    };
    await tick('initializing', T);
    await tick('failed', T + 5 * MIN);
    expect(seenSince.get('cfg-1')).toBe(T);
    await tick('disconnected', T + 10 * MIN);
    expect(gw.stopSession).not.toHaveBeenCalled();
    const summary = await tick('initializing', T + 15 * MIN);
    expect(summary).toEqual({ checked: 1, parked: 1, kept: 0, failed: 0 });
    expect(gw.stopSession).toHaveBeenCalledTimes(1);
  });

  it('counts a failed stop, does not throw, and goes on to the next number', async () => {
    const second = { ...row, id: 'cfg-2', phone_number_id: 'sess-2' };
    gw.stopSession
      .mockRejectedValueOnce(new OpenWAError('down', 503))
      .mockResolvedValueOnce(undefined);
    const seenSince = new Map([
      ['cfg-1', T - 11 * MIN],
      ['cfg-2', T - 11 * MIN],
    ]);
    const { db } = fakeAdmin({ abandoned: [], idle: [row, second] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 2, parked: 1, kept: 0, failed: 1 });
    expect(seenSince.has('cfg-1')).toBe(true);
    expect(seenSince.has('cfg-2')).toBe(false);
  });

  it('stops at most 3 sessions a tick', async () => {
    const rows = [1, 2, 3, 4, 5].map((n) => ({
      ...row,
      id: `cfg-${n}`,
      phone_number_id: `sess-${n}`,
    }));
    const seenSince = new Map(rows.map((r) => [r.id, T - 11 * MIN]));
    const { db } = fakeAdmin({ abandoned: [], idle: rows });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince,
      wanted: new Map(),
    });
    expect(gw.stopSession).toHaveBeenCalledTimes(3);
    expect(summary).toEqual({ checked: 5, parked: 3, kept: 2, failed: 0 });
  });

  it('starts the session again when Scan again arrives during the stop', async () => {
    const wanted = new Map<string, number>();
    gw.stopSession.mockImplementation(async () => {
      wanted.set('cfg-1', T + 1);
    });
    gw.startSession.mockRejectedValue(
      new OpenWAError('Session is already starting', 400)
    );
    const { db } = fakeAdmin({ abandoned: [], idle: [row] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: seen(),
      wanted,
    });
    expect(gw.startSession).toHaveBeenCalledWith({
      apiKey: 'admin-key',
      sessionId: 'sess-1',
    });
    expect(summary).toMatchObject({ parked: 0, kept: 1, failed: 0 });
    expect(console.error).not.toHaveBeenCalled();
  });

  it('keeps a number whose gateway read fails', async () => {
    gw.getSession.mockRejectedValue(new OpenWAError('down', 503));
    const { db } = fakeAdmin({ abandoned: [], idle: [row] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: seen(),
      wanted: new Map(),
    });
    expect(summary).toEqual({ checked: 1, parked: 0, kept: 1, failed: 0 });
    expect(gw.stopSession).not.toHaveBeenCalled();
  });

  it('forgets numbers the list no longer returns', async () => {
    const seenSince = seen(T - MIN, 'cfg-gone');
    const { db } = fakeAdmin({ abandoned: [], idle: [] });
    await parkIdleOpenWASessions(db, { now: at(T), seenSince });
    expect(seenSince.size).toBe(0);
  });

  it('reads nothing without the admin key', async () => {
    vi.stubEnv('OPENWA_API_KEY', '');
    const { db, queries } = fakeAdmin({ abandoned: [], idle: [row] });
    const summary = await parkIdleOpenWASessions(db, {
      now: at(T),
      seenSince: seen(),
    });
    expect(summary).toEqual({ checked: 0, parked: 0, kept: 0, failed: 0 });
    expect(queries).toEqual([]);
    expect(gw.getSession).not.toHaveBeenCalled();
  });
});
