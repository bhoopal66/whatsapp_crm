import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MeetingCallEngine } from '@/hooks/use-meeting-call';

import {
  isSeatedElsewhere,
  PRESENCE_WINDOW_MS,
  seatClosedAction,
  SLEPT_AFTER_MS,
} from './presence';

// The silent-seat sweep (lapse.ts) closes the seat of a device that slept.
// Waking up takes a new seat; a seat another tab took still ends this one.

const db = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
}));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from(table: string) {
      const list = { data: db.rows[table] ?? [], error: null };
      const chain = {
        select: () => chain,
        eq: () => chain,
        is: () => chain,
        maybeSingle: async () => ({ data: null, error: null }),
        then: (ok: (v: unknown) => unknown) => Promise.resolve(list).then(ok),
      };
      return chain;
    },
  }),
}));

interface Inner {
  attached: boolean;
  pc: unknown;
  participantId: string | null;
  viewer: { userId: string | null };
  audio: MediaStreamTrack | null;
  api: () => Promise<unknown>;
  heartbeat: () => Promise<void>;
  reconnect: () => Promise<void>;
  isRemoved: (id: string) => Promise<boolean>;
}

describe('seatClosedAction', () => {
  const at = (over: Partial<Parameters<typeof seatClosedAction>[0]>) =>
    seatClosedAction({
      now: 1_000_000,
      lastBeatAt: 1_000_000 - SLEPT_AFTER_MS - 1,
      seatedElsewhere: false,
      ...over,
    });

  it('rejoins after a gap in our own beats, and only then', () => {
    expect(SLEPT_AFTER_MS).toBe(90_000);
    expect(at({})).toBe('rejoin');
    expect(at({ lastBeatAt: 1_000_000 - SLEPT_AFTER_MS })).toBe('leave');
    expect(at({ lastBeatAt: null })).toBe('leave');
  });

  it('never takes the seat of the device we moved to', () => {
    expect(at({ seatedElsewhere: true })).toBe('leave');
  });
});

describe('a seat closed while the device slept', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    db.rows = {};
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function wake(sleptMs: number, removed = false) {
    const engine = new MeetingCallEngine('m');
    const inner = engine as unknown as Inner;
    const stop = vi.fn();
    inner.attached = true;
    inner.pc = { close: vi.fn() };
    inner.participantId = 'seat-1';
    inner.viewer = { userId: 'u1' };
    inner.audio = { kind: 'audio', enabled: false, stop } as never;
    const statuses = [200, 404];
    inner.api = async () => {
      const status = statuses.shift() ?? 404;
      return { ok: status === 200, status, body: {} };
    };
    inner.isRemoved = async () => removed;
    inner.reconnect = vi.fn(async () => {});
    await inner.heartbeat();
    vi.setSystemTime(Date.now() + sleptMs);
    await inner.heartbeat();
    return { engine, inner, stop };
  }

  it('rejoins, keeping the microphone as it was', async () => {
    const s = await wake(240_000);
    expect(s.inner.reconnect).toHaveBeenCalledTimes(1);
    expect(s.stop).not.toHaveBeenCalled();
    expect(s.inner.audio).toMatchObject({ enabled: false });
    expect(s.engine.getSnapshot().error).toBeNull();
  });

  it('leaves when the beats went on until now', async () => {
    const s = await wake(20_000);
    expect(s.inner.reconnect).not.toHaveBeenCalled();
    expect(s.engine.getSnapshot()).toMatchObject({ error: 'seat_closed' });
  });

  it('leaves a person the host removed', async () => {
    const s = await wake(240_000, true);
    expect(s.inner.reconnect).not.toHaveBeenCalled();
    expect(s.engine.getSnapshot().phase).toBe('removed');
  });

  it('leaves when the person sits in the meeting on another device', async () => {
    db.rows.meeting_participants = [
      {
        id: 'seat-2',
        last_seen_at: new Date(Date.now() + 240_000).toISOString(),
      },
    ];
    const s = await wake(240_000);
    expect(s.inner.reconnect).not.toHaveBeenCalled();
    expect(s.engine.getSnapshot()).toMatchObject({ error: 'seat_closed' });
  });
});

describe('isSeatedElsewhere', () => {
  const now = 1_000_000;
  const row = (id: string, ageMs: number) => ({
    id,
    last_seen_at: new Date(now - ageMs).toISOString(),
  });

  it('is true for a fresh row of another seat only', () => {
    const ok = (data: ReturnType<typeof row>[]) =>
      isSeatedElsewhere({ data, error: null }, 'mine', now);
    expect(ok([row('phone', 1_000)])).toBe(true);
    expect(ok([row('mine', 1_000)])).toBe(false);
    expect(ok([row('phone', PRESENCE_WINDOW_MS + 1)])).toBe(false);
    expect(ok([])).toBe(false);
  });

  it('treats a failed read as seated elsewhere, so the rejoin is not made', () => {
    expect(
      isSeatedElsewhere({ data: null, error: { code: '500' } }, 'm', now)
    ).toBe(true);
  });
});
