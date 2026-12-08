import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const { getSession, getQr, startSession, stopSession, decrypt } = vi.hoisted(
  () => ({
    getSession: vi.fn(),
    getQr: vi.fn(),
    startSession: vi.fn(),
    stopSession: vi.fn(),
    decrypt: vi.fn(),
  })
);

vi.mock('./openwa-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./openwa-api')>()),
  getSession,
  getQr,
  startSession,
  stopSession,
}));
vi.mock('./encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./encryption')>()),
  decrypt,
}));

import { OpenWAError } from './openwa-api';
import {
  OPENWA_FRESH_QR_MS,
  OPENWA_PROBE_CACHE_MS,
  probeOpenWANumber,
  loadOpenWARow,
  startOpenWANumber,
  resetOpenWAProbeCache,
  type OpenWARow,
} from './openwa-number';
import { openwaScanWanted, resetOpenWAScanRecords } from './openwa-wanted';

const db = {} as SupabaseClient;
const row: OpenWARow = {
  id: 'cfg-1',
  phone_number_id: 'sess-1',
  access_token: 'enc',
  waba_id: null,
  status: 'connecting',
  connected_at: null,
  is_personal: false,
};
const throttled = () =>
  new OpenWAError('ThrottlerException: Too Many Requests', 429);

beforeEach(() => {
  resetOpenWAProbeCache();
  resetOpenWAScanRecords();
  getSession.mockReset();
  getQr.mockReset();
  startSession.mockReset();
  stopSession.mockReset();
  decrypt.mockReset();
  decrypt.mockReturnValue('session-key');
});

describe('probeOpenWANumber — OpenWA throttling', () => {
  it('answers a throttled read with no last known state as a 429, not a 502', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getSession.mockRejectedValue(throttled());
    const res = await probeOpenWANumber(db, 'acct-1', row);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'The OpenWA gateway is busy. Try again shortly.',
    });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('never answers a throttled read with an older state', async () => {
    // A stale "qr_ready" would let the close-check log out a phone that
    // had just linked; a stale "ready" would show a dropped phone as
    // connected. Throttled is "unknown", whatever was read before.
    let t = 1_000_000;
    const now = () => t;
    getSession.mockResolvedValueOnce({ status: 'qr_ready' });
    getQr.mockResolvedValueOnce({ qrCode: 'data:qr' });
    const first = await probeOpenWANumber(db, 'acct-1', row, { now });
    expect(await first.json()).toEqual({
      status: 'qr_ready',
      qrCode: 'data:qr',
    });

    t += OPENWA_PROBE_CACHE_MS;
    getSession.mockRejectedValueOnce(throttled());
    const second = await probeOpenWANumber(db, 'acct-1', row, { now });
    expect(second.status).toBe(429);
    expect(second.headers.get('Retry-After')).toBe('5');
  });

  it('still answers 502 for a gateway that really failed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getSession.mockRejectedValue(new OpenWAError('boom', 500));
    const res = await probeOpenWANumber(db, 'acct-1', row);
    expect(res.status).toBe(502);
    error.mockRestore();
  });
});

describe('probeOpenWANumber — per-number cache', () => {
  it('shares one gateway read between callers within the cache window', async () => {
    let t = 5_000_000;
    const now = () => t;
    getSession.mockResolvedValue({ status: 'initializing' });
    const answers = await Promise.all([
      probeOpenWANumber(db, 'acct-1', row, { now }),
      probeOpenWANumber(db, 'acct-1', row, { now }),
      probeOpenWANumber(db, 'acct-1', row, { now }),
    ]);
    t += OPENWA_PROBE_CACHE_MS - 1;
    answers.push(await probeOpenWANumber(db, 'acct-1', row, { now }));
    expect(getSession).toHaveBeenCalledTimes(1);
    for (const res of answers) {
      expect(await res.json()).toEqual({ status: 'initializing' });
    }

    t += 1;
    await probeOpenWANumber(db, 'acct-1', row, { now });
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it('keeps numbers apart', async () => {
    getSession.mockResolvedValue({ status: 'initializing' });
    await probeOpenWANumber(db, 'acct-1', row);
    await probeOpenWANumber(db, 'acct-1', { ...row, id: 'cfg-2' });
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it('gives a fresh read (the close-check) its own gateway read, which then serves the poll', async () => {
    let t = 7_000_000;
    const now = () => t;
    getSession.mockResolvedValueOnce({ status: 'qr_ready' });
    getQr.mockResolvedValueOnce({ qrCode: 'data:qr' });
    await probeOpenWANumber(db, 'acct-1', row, { now });

    // The phone links a moment later, inside the poll's shared window.
    t += 1_000;
    getSession.mockResolvedValue({ status: 'authenticating' });
    const check = await probeOpenWANumber(db, 'acct-1', row, {
      now,
      fresh: true,
    });
    expect(await check.json()).toEqual({ status: 'authenticating' });
    expect(getSession).toHaveBeenCalledTimes(2);

    const poll = await probeOpenWANumber(db, 'acct-1', row, { now });
    expect(await poll.json()).toEqual({ status: 'authenticating' });
    expect(getSession).toHaveBeenCalledTimes(2);
  });
});

describe('loadOpenWARow — a failed read', () => {
  it('throws instead of reading as an absent number', async () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq']) chain[m] = () => chain;
    chain.maybeSingle = async () => ({
      data: null,
      error: { message: 'connection reset' },
    });
    const failing = { from: () => chain } as unknown as SupabaseClient;
    await expect(
      loadOpenWARow(failing, { accountId: 'acct-1', configId: 'cfg-1' })
    ).rejects.toThrow(/connection reset/);
  });

  it('still returns null for a number that is not there', async () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq']) chain[m] = () => chain;
    chain.maybeSingle = async () => ({ data: null, error: null });
    const empty = { from: () => chain } as unknown as SupabaseClient;
    expect(
      await loadOpenWARow(empty, { accountId: 'acct-1', configId: 'cfg-1' })
    ).toBeNull();
  });
});

describe('startOpenWANumber — "Scan again"', () => {
  it('starts a disconnected session with its own scoped key', async () => {
    getSession.mockResolvedValue({ status: 'disconnected' });
    startSession.mockResolvedValue(undefined);
    const res = await startOpenWANumber('acct-1', row);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      started: true,
      status: 'disconnected',
    });
    expect(decrypt).toHaveBeenCalledWith('enc');
    expect(startSession).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledWith({
      apiKey: 'session-key',
      sessionId: 'sess-1',
    });
  });

  it('starts a failed session', async () => {
    getSession.mockResolvedValue({ status: 'failed' });
    startSession.mockResolvedValue(undefined);
    const res = await startOpenWANumber('acct-1', row);
    expect(await res.json()).toEqual({ started: true, status: 'failed' });
    expect(startSession).toHaveBeenCalledTimes(1);
  });

  // `qr_ready` left this list on purpose: a waiting code is restarted
  // (see the fresh-code cases below).
  it.each([
    'ready',
    'initializing',
    'authenticating',
    'action_required',
    'some_future_status',
  ])('never starts or stops a %s session', async (status) => {
    getSession.mockResolvedValue({ status });
    const res = await startOpenWANumber('acct-1', row);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: false, status });
    expect(startSession).not.toHaveBeenCalled();
    expect(stopSession).not.toHaveBeenCalled();
  });

  it('records every request for the code, whatever the status', async () => {
    getSession.mockResolvedValue({ status: 'ready' });
    await startOpenWANumber('acct-1', row, { now: () => 1_234 });
    expect(openwaScanWanted.get('cfg-1')).toBe(1_234);
  });

  it('restarts a qr_ready session this process did not start: stop, then start', async () => {
    getSession.mockResolvedValue({ status: 'qr_ready' });
    stopSession.mockResolvedValue(undefined);
    startSession.mockResolvedValue(undefined);
    const res = await startOpenWANumber('acct-1', row);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: true, status: 'qr_ready' });
    const creds = { apiKey: 'session-key', sessionId: 'sess-1' };
    expect(stopSession).toHaveBeenCalledWith(creds);
    expect(startSession).toHaveBeenCalledWith(creds);
    expect(stopSession.mock.invocationCallOrder[0]).toBeLessThan(
      startSession.mock.invocationCallOrder[0]
    );
  });

  it('leaves a qr_ready code it started a minute ago alone, and restarts one from 4 minutes ago', async () => {
    let t = 50_000_000;
    const now = () => t;
    getSession.mockResolvedValueOnce({ status: 'disconnected' });
    startSession.mockResolvedValue(undefined);
    stopSession.mockResolvedValue(undefined);
    await startOpenWANumber('acct-1', row, { now });
    expect(startSession).toHaveBeenCalledTimes(1);

    t += 60_000;
    getSession.mockResolvedValueOnce({ status: 'qr_ready' });
    const fresh = await startOpenWANumber('acct-1', row, { now });
    expect(await fresh.json()).toEqual({ started: false, status: 'qr_ready' });
    expect(stopSession).not.toHaveBeenCalled();
    expect(startSession).toHaveBeenCalledTimes(1);

    t += 3 * 60_000;
    expect(t - 50_000_000).toBeGreaterThan(OPENWA_FRESH_QR_MS);
    getSession.mockResolvedValueOnce({ status: 'qr_ready' });
    const stale = await startOpenWANumber('acct-1', row, { now });
    expect(await stale.json()).toEqual({ started: true, status: 'qr_ready' });
    expect(stopSession).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledTimes(2);
  });

  it('starts nothing when the stop fails, and answers an error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getSession.mockResolvedValue({ status: 'qr_ready' });
    stopSession.mockRejectedValue(
      new OpenWAError('stop incomplete', 502, {
        code: 'SESSION_STOP_INCOMPLETE',
      })
    );
    const res = await startOpenWANumber('acct-1', row);
    expect(res.status).toBe(502);
    expect((await res.json()).started).toBeUndefined();
    expect(startSession).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it.each(['Session is already starting', 'Session is already started'])(
    "reads OpenWA's 400 %j as fine: a start is under way",
    async (message) => {
      getSession.mockResolvedValue({ status: 'disconnected' });
      startSession.mockRejectedValue(new OpenWAError(message, 400));
      const res = await startOpenWANumber('acct-1', row);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        started: true,
        status: 'disconnected',
      });
    }
  );

  it("answers OpenWA's 409 (logout still tearing down) as retry-later, not started", async () => {
    getSession.mockResolvedValue({ status: 'disconnected' });
    startSession.mockRejectedValue(
      new OpenWAError('credential teardown pending', 409, {
        code: 'SESSION_NAME_TEARDOWN_PENDING',
      })
    );
    const res = await startOpenWANumber('acct-1', row);
    expect(res.status).toBe(409);
    expect(res.headers.get('Retry-After')).toBe('5');
    const body = await res.json();
    expect(body.started).toBeUndefined();
    expect(body.error).toMatch(/still being logged out/);
  });

  it("answers OpenWA's session-cap 400 as a failure, not as already starting", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getSession.mockResolvedValue({ status: 'disconnected' });
    startSession.mockRejectedValue(
      new OpenWAError('Maximum concurrent sessions reached (12)', 400)
    );
    const res = await startOpenWANumber('acct-1', row);
    expect(res.status).toBe(502);
    expect((await res.json()).started).toBeUndefined();
    error.mockRestore();
  });

  it('makes the next poll read the gateway again after a non-409 failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let t = 8_000_000;
    const now = () => t;
    getSession.mockResolvedValueOnce({ status: 'disconnected' });
    await probeOpenWANumber(db, 'acct-1', row, { now });

    getSession.mockResolvedValueOnce({ status: 'disconnected' });
    startSession.mockRejectedValue(new OpenWAError('boom', 500));
    const failed = await startOpenWANumber('acct-1', row);
    expect(failed.status).not.toBe(200);

    t += 1;
    getSession.mockResolvedValueOnce({ status: 'initializing' });
    const poll = await probeOpenWANumber(db, 'acct-1', row, { now });
    expect(await poll.json()).toEqual({ status: 'initializing' });
    expect(getSession).toHaveBeenCalledTimes(3);
    error.mockRestore();
  });

  it('answers an unreachable gateway as the probe does', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unreachable = () =>
      new OpenWAError('OpenWA gateway unreachable', 503);
    getSession.mockRejectedValue(unreachable());
    const probe = await probeOpenWANumber(db, 'acct-1', row);
    const start = await startOpenWANumber('acct-1', row);
    expect(start.status).toBe(probe.status);
    expect(start.status).toBe(502);
    expect(await start.json()).toEqual(await probe.json());

    // A start that fails the same way answers the same.
    getSession.mockResolvedValue({ status: 'disconnected' });
    startSession.mockRejectedValue(unreachable());
    const failed = await startOpenWANumber('acct-1', row);
    expect(failed.status).toBe(502);
    error.mockRestore();
  });

  it('answers a throttled gateway as the probe does', async () => {
    getSession.mockRejectedValue(throttled());
    const res = await startOpenWANumber('acct-1', row);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('5');
    expect(await res.json()).toEqual({
      error: 'The OpenWA gateway is busy. Try again shortly.',
    });
  });

  it('answers 500 for a key it cannot decrypt, without a gateway call', async () => {
    decrypt.mockImplementation(() => {
      throw new Error('bad ciphertext');
    });
    const res = await startOpenWANumber('acct-1', row);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'The stored OpenWA key cannot be read. Disconnect and reconnect.',
    });
    expect(getSession).not.toHaveBeenCalled();
  });

  it('makes the next poll read the gateway again', async () => {
    let t = 9_000_000;
    const now = () => t;
    getSession.mockResolvedValueOnce({ status: 'disconnected' });
    await probeOpenWANumber(db, 'acct-1', row, { now });

    getSession.mockResolvedValueOnce({ status: 'disconnected' });
    startSession.mockResolvedValue(undefined);
    await startOpenWANumber('acct-1', row);

    // Inside the probe's shared window: without the start it would
    // answer the cached `disconnected`.
    t += 1;
    getSession.mockResolvedValueOnce({ status: 'initializing' });
    const poll = await probeOpenWANumber(db, 'acct-1', row, { now });
    expect(await poll.json()).toEqual({ status: 'initializing' });
    expect(getSession).toHaveBeenCalledTimes(3);
  });
});
