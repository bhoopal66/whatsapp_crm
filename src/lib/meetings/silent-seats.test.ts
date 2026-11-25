import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const cutSeats = vi.hoisted(() => vi.fn());
vi.mock('./cut', () => ({ cutSeats }));

import { runSilentSeatSweep, silentSeats } from './lapse';

const NOW = Date.parse('2026-11-25T10:00:00.000Z');
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();
const seat = (id: string, user_id: string, seen: string, meeting_id = 'm') => ({
  id,
  user_id,
  meeting_id,
  last_seen_at: seen,
  cf_session_id: `cf-${id}`,
});

describe('silentSeats', () => {
  it('finds a seat that stopped beating while somebody else still does', () => {
    const here = seat('1', 'a', ago(10));
    const quiet = seat('2', 'b', ago(300));
    expect(silentSeats([here, quiet], NOW)).toEqual([quiet]);
  });

  it('leaves a late beat, an outage, the same person and another meeting', () => {
    expect(
      silentSeats([seat('1', 'a', ago(10)), seat('2', 'b', ago(110))], NOW)
    ).toEqual([]);
    expect(
      silentSeats([seat('1', 'a', ago(200)), seat('2', 'b', ago(300))], NOW)
    ).toEqual([]);
    expect(
      silentSeats([seat('1', 'b', ago(10)), seat('2', 'b', ago(300))], NOW)
    ).toEqual([]);
    expect(
      silentSeats([seat('1', 'a', ago(10)), seat('2', 'b', ago(300), 'n')], NOW)
    ).toEqual([]);
    expect(
      silentSeats([seat('1', 'a', ago(10)), seat('2', 'b', 'infinity')], NOW)
    ).toEqual([]);
  });
});

describe('runSilentSeatSweep', () => {
  let seats: ReturnType<typeof seat>[];
  let failClose = false;
  let failRead = false;
  const closes: Record<string, unknown>[] = [];
  const admin = {
    from: () => {
      let patch: unknown = null;
      const match: Record<string, unknown> = {};
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'is', 'order', 'limit']) q[m] = () => q;
      q.eq = (c: string, v: unknown) => ((match[c] = v), q);
      q.update = (p: unknown) => ((patch = p), q);
      q.then = (ok: (v: unknown) => unknown) => {
        if (!patch) {
          return ok(
            failRead
              ? { data: null, error: { message: 'down' } }
              : { data: seats, error: null }
          );
        }
        closes.push(match);
        if (failClose) return ok({ data: null, error: { code: '57014' } });
        return ok({
          data: seats.filter(
            (s) => s.id === match.id && s.last_seen_at === match.last_seen_at
          ),
          error: null,
        });
      };
      return q;
    },
  } as unknown as SupabaseClient;

  beforeEach(() => {
    cutSeats.mockReset();
    closes.length = 0;
    failClose = false;
    failRead = false;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    seats = [seat('1', 'a', ago(5)), seat('2', 'b', ago(300))];
  });

  it('cuts on the second pass in a row, and only that seat', async () => {
    const memory = new Map<string, string>();
    expect(await runSilentSeatSweep(admin, memory)).toEqual({
      checked: 2,
      cut: 0,
    });
    expect(cutSeats).not.toHaveBeenCalled();
    expect(await runSilentSeatSweep(admin, memory)).toEqual({
      checked: 2,
      cut: 1,
    });
    expect(closes).toEqual([{ id: '2', last_seen_at: ago(300) }]);
    expect(cutSeats).toHaveBeenCalledWith([
      expect.objectContaining({ cf_session_id: 'cf-2' }),
    ]);
  });

  it('starts again when the client beat in between, or a pass failed', async () => {
    const memory = new Map<string, string>();
    await runSilentSeatSweep(admin, memory);
    seats[1] = seat('2', 'b', ago(150));
    expect((await runSilentSeatSweep(admin, memory)).cut).toBe(0);
    failRead = true;
    await expect(runSilentSeatSweep(admin, memory)).rejects.toThrow('down');
    failRead = false;
    expect((await runSilentSeatSweep(admin, memory)).cut).toBe(0);
    expect((await runSilentSeatSweep(admin, memory)).cut).toBe(1);
  });

  it('tries again when a seat could not be closed', async () => {
    const memory = new Map<string, string>();
    await runSilentSeatSweep(admin, memory);
    failClose = true;
    expect((await runSilentSeatSweep(admin, memory)).cut).toBe(0);
    failClose = false;
    expect((await runSilentSeatSweep(admin, memory)).cut).toBe(1);
  });
});
