import { describe, expect, it, vi } from 'vitest';

import { localDateIn, staffAlertTimeZone, startOfLocalDay } from './zone';

function client(answer: { data: unknown; error: unknown }) {
  const calls: unknown[][] = [];
  const q = {
    select: (...a: unknown[]) => (calls.push(['select', ...a]), q),
    eq: (...a: unknown[]) => (calls.push(['eq', ...a]), q),
    maybeSingle: async () => answer,
  };
  const supabase = {
    from: (t: string) => (calls.push(['from', t]), q),
  };
  return { supabase: supabase as never, calls };
}

describe('staffAlertTimeZone', () => {
  it("reads the workspace's Team activity zone", async () => {
    const { supabase, calls } = client({
      data: { timezone: 'Europe/London' },
      error: null,
    });
    expect(await staffAlertTimeZone(supabase, 'acc')).toBe('Europe/London');
    expect(calls).toContainEqual(['from', 'team_activity_settings']);
    expect(calls).toContainEqual(['eq', 'account_id', 'acc']);
  });

  it('falls back to Asia/Dubai for no row, an invalid zone or an error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const answer of [
      { data: null, error: null },
      { data: { timezone: '+04' }, error: null },
      { data: { timezone: 'Not/AZone' }, error: null },
      { data: { timezone: null }, error: null },
      { data: null, error: { code: '42P01', message: 'x' } },
    ]) {
      expect(await staffAlertTimeZone(client(answer).supabase, 'acc')).toBe(
        'Asia/Dubai'
      );
    }
    warn.mockRestore();
  });
});

describe('localDateIn', () => {
  it('gives the date on the local wall clock', () => {
    const at = new Date('2026-12-10T21:30:00Z');
    expect(localDateIn('Asia/Dubai', at)).toBe('2026-12-11');
    expect(localDateIn('UTC', at)).toBe('2026-12-10');
    expect(localDateIn('America/New_York', at)).toBe('2026-12-10');
  });
});

describe('startOfLocalDay', () => {
  it('is local midnight as an instant', () => {
    const at = new Date('2026-12-10T21:30:00Z');
    expect(startOfLocalDay('Asia/Dubai', at).toISOString()).toBe(
      '2026-12-10T20:00:00.000Z'
    );
    expect(startOfLocalDay('UTC', at).toISOString()).toBe(
      '2026-12-10T00:00:00.000Z'
    );
    expect(startOfLocalDay('America/New_York', at).toISOString()).toBe(
      '2026-12-10T05:00:00.000Z'
    );
  });

  it('holds on the day the clocks change', () => {
    // London goes to BST at 01:00 UTC on 2026-03-29: midnight was GMT.
    expect(
      startOfLocalDay(
        'Europe/London',
        new Date('2026-03-29T12:00:00Z')
      ).toISOString()
    ).toBe('2026-03-29T00:00:00.000Z');
    // And back on 2026-10-25: midnight was BST.
    expect(
      startOfLocalDay(
        'Europe/London',
        new Date('2026-10-25T12:00:00Z')
      ).toISOString()
    ).toBe('2026-10-24T23:00:00.000Z');
  });
});
