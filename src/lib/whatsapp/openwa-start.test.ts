import { beforeEach, describe, expect, it, vi } from 'vitest';

const gw = vi.hoisted(() => ({
  createSession: vi.fn(),
  createScopedKey: vi.fn(),
  createWebhook: vi.fn(),
  startSession: vi.fn(),
  getSession: vi.fn(),
  deleteSession: vi.fn(),
  revokeKey: vi.fn(),
  findScopedKeyIds: vi.fn(),
}));
vi.mock('./openwa-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./openwa-api')>()),
  ...gw,
}));

import { OpenWAError } from './openwa-api';
import {
  OPENWA_AFTER_START_MS,
  OPENWA_START_BUDGET_MS,
  OPENWA_START_FAILURES,
  OPENWA_START_TRY_MS,
  OpenWANoCodeError,
  openFreshSession,
  startClock,
} from './openwa-start';

let t: number;
const now = () => t;
/** Our own time limit, as `openwaRequest` reports it. */
const timedOut = () => {
  const err = new OpenWAError('OpenWA request failed: timed out', 503);
  err.cause = new DOMException('timed out', 'TimeoutError');
  return err;
};
/** A start that shows nothing: the whole limit goes by. */
const hang = async ({ timeoutMs }: { timeoutMs: number }) => {
  t += timeoutMs;
  throw timedOut();
};
const open = () =>
  openFreshSession({ adminKey: 'admin-key', clock: startClock(now) });
const limits = () => gw.startSession.mock.calls.map(([a]) => a.timeoutMs);

beforeEach(() => {
  vi.stubEnv('OPENWA_WEBHOOK_BASE_URL', 'http://host.docker.internal:3000');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  t = 1_000_000;
  for (const fn of Object.values(gw)) fn.mockReset();
  let n = 0;
  gw.createSession.mockImplementation(async () => ({
    id: `sess-${++n}`,
    status: 'created',
  }));
  gw.createScopedKey.mockImplementation(
    async ({ sessionId }: { sessionId: string }) => ({
      id: `key-of-${sessionId}`,
      apiKey: `scoped-${sessionId}`,
    })
  );
  gw.getSession.mockResolvedValue({ status: 'initializing', phone: null });
});

describe('openFreshSession', () => {
  it('removes a session that shows no code and opens another', async () => {
    gw.startSession.mockImplementationOnce(hang);
    const opened = await open();
    expect(opened).toEqual({
      ok: true,
      session: {
        sessionId: 'sess-2',
        keyId: 'key-of-sess-2',
        apiKey: 'scoped-sess-2',
        secret: gw.createWebhook.mock.calls[1][0].secret,
      },
    });
    expect(limits()).toEqual([OPENWA_START_TRY_MS, OPENWA_START_TRY_MS]);
    expect(gw.createSession.mock.calls[0][0].timeoutMs).toBe(30_000);

    // The first is gone, key and all, before the second is created.
    expect(gw.revokeKey.mock.calls).toEqual([
      [{ adminKey: 'admin-key', keyId: 'key-of-sess-1', timeoutMs: 30_000 }],
    ]);
    expect(gw.deleteSession.mock.calls).toEqual([
      [{ adminKey: 'admin-key', sessionId: 'sess-1', timeoutMs: 30_000 }],
    ]);
    expect(gw.deleteSession.mock.invocationCallOrder[0]).toBeLessThan(
      gw.createSession.mock.invocationCallOrder[1]
    );
    // Each session has a webhook secret of its own.
    expect(gw.createWebhook.mock.calls[0][0].secret).not.toBe(
      gw.createWebhook.mock.calls[1][0].secret
    );
  });

  it('gives up inside the time there is, with the last try getting the rest', async () => {
    const began = t;
    gw.startSession.mockImplementation(hang);
    const opened = await open();
    expect(opened).toEqual({
      ok: false,
      error: expect.any(OpenWANoCodeError),
      clean: true,
    });
    expect(limits()).toEqual([15_000, 15_000, 15_000, 15_000, 20_000]);
    expect(t - began).toBe(OPENWA_START_BUDGET_MS);
    expect(gw.createSession).toHaveBeenCalledTimes(5);
    expect(gw.deleteSession).toHaveBeenCalledTimes(5);
    expect(gw.revokeKey).toHaveBeenCalledTimes(5);
  });

  it.each([
    { status: 'qr_ready', phone: null },
    { status: 'authenticating', phone: null },
    { status: 'initializing', phone: '971500000001' },
  ])('keeps a session that got there as the limit ran out: %j', async (now) => {
    gw.startSession.mockImplementationOnce(hang);
    gw.getSession.mockResolvedValue(now);
    expect(await open()).toMatchObject({
      ok: true,
      session: { sessionId: 'sess-1' },
    });
    expect(gw.deleteSession).not.toHaveBeenCalled();
  });

  it("takes the gateway's own time limit (504) as no code too", async () => {
    gw.startSession.mockRejectedValueOnce(new OpenWAError('auth timeout', 504));
    expect(await open()).toMatchObject({
      ok: true,
      session: { sessionId: 'sess-2' },
    });
  });

  it('opens another when the gateway fails to start one, a few times', async () => {
    const error = new OpenWAError('Internal server error', 500);
    gw.startSession.mockRejectedValueOnce(error);
    expect(await open()).toMatchObject({
      ok: true,
      session: { sessionId: 'sess-2' },
    });
    expect(gw.deleteSession.mock.calls.map(([a]) => a.sessionId)).toEqual([
      'sess-1',
    ]);

    gw.createSession.mockClear();
    gw.deleteSession.mockClear();
    gw.startSession.mockRejectedValue(error);
    expect(await open()).toEqual({ ok: false, error, clean: true });
    expect(gw.createSession).toHaveBeenCalledTimes(OPENWA_START_FAILURES);
    expect(gw.deleteSession).toHaveBeenCalledTimes(OPENWA_START_FAILURES);
  });

  it('does not try again when no session could be made', async () => {
    const error = new OpenWAError('Internal server error', 500);
    gw.createSession.mockRejectedValue(error);
    expect(await open()).toEqual({ ok: false, error, clean: true });
    expect(gw.createSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a refusal', new OpenWAError('Maximum concurrent sessions reached', 400)],
    ['a gateway that cannot be reached', new OpenWAError('refused', 503)],
  ])('does not try again after %s', async (_, error) => {
    gw.startSession.mockImplementation(async () => {
      t += 1_000;
      throw error;
    });
    expect(await open()).toEqual({ ok: false, error, clean: true });
    expect(gw.createSession).toHaveBeenCalledTimes(1);
    expect(gw.deleteSession).toHaveBeenCalledTimes(1);
  });

  it('opens no other session while one that hangs could not be removed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    gw.startSession.mockImplementation(hang);
    gw.deleteSession.mockRejectedValue(new OpenWAError('busy', 500));
    expect(await open()).toEqual({
      ok: false,
      error: expect.any(OpenWANoCodeError),
      clean: false,
    });
    expect(gw.createSession).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('knows that a create it stopped waiting for may still go through', async () => {
    const error = timedOut();
    gw.createSession.mockRejectedValue(error);
    expect(await open()).toEqual({ ok: false, error, clean: false });
    const refused = new OpenWAError('refused', 503);
    gw.createSession.mockRejectedValue(refused);
    expect(await open()).toEqual({ ok: false, error: refused, clean: true });
  });

  it('counts a session that is gone already as removed', async () => {
    gw.startSession.mockImplementationOnce(hang);
    gw.deleteSession.mockRejectedValue(new OpenWAError('not found', 404));
    expect(await open()).toMatchObject({
      ok: true,
      session: { sessionId: 'sess-2' },
    });
  });

  // Cloudflare drops a request that has not answered within 100 s.
  describe('answers in time', () => {
    // At the very end a short start, its check and two calls to clear up
    // still get a second each.
    const LATEST = OPENWA_START_BUDGET_MS + OPENWA_AFTER_START_MS + 4_000;

    it.each([5_000, 10_000, 15_000, 20_000, 25_000, 29_000, 60_000])(
      'when the gateway starts to take %i ms for a call, at whichever call',
      async (ms) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        gw.startSession.mockImplementation(hang);
        let calls = 0;
        let slowFrom = 0;
        for (const [name, fn] of Object.entries(gw)) {
          if (name === 'startSession') continue;
          const answer = fn.getMockImplementation() ?? (async () => undefined);
          fn.mockImplementation(async (a: { timeoutMs?: number }) => {
            if (++calls < slowFrom) return answer(a);
            const limit = a.timeoutMs ?? 30_000;
            t += Math.min(ms, limit);
            if (ms >= limit) throw timedOut();
            return answer(a);
          });
        }
        // Five tries make six calls each, the start aside.
        for (slowFrom = 1; slowFrom <= 31; slowFrom++) {
          calls = 0;
          const began = t;
          expect((await open()).ok).toBe(false);
          expect(t - began).toBeLessThanOrEqual(LATEST);
        }
        expect(calls).toBe(30);
      }
    );

    it('gives a call its usual limit while there is time', () => {
      const clock = startClock(now);
      expect(clock.callMs()).toBe(30_000);
      t += OPENWA_START_BUDGET_MS;
      expect(clock.callMs()).toBe(OPENWA_AFTER_START_MS);
      t += OPENWA_AFTER_START_MS;
      expect(clock.callMs()).toBe(1_000);
    });
  });
});
