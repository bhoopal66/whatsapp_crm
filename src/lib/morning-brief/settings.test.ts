import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { leaderTimeAfterSend, morningBriefEnabled } from './settings';

describe('leaderTimeAfterSend', () => {
  it('leaves a leader time that is still after the send time', () => {
    expect(leaderTimeAfterSend('08:00', '10:00')).toBe('10:00');
    expect(leaderTimeAfterSend('11:59', '12:00')).toBe('12:00');
  });

  it('moves a leader time at the send time to an hour after it', () => {
    expect(leaderTimeAfterSend('10:00', '10:00')).toBe('11:00');
  });

  it('moves a leader time before the send time to an hour after it', () => {
    expect(leaderTimeAfterSend('11:45', '10:00')).toBe('12:45');
    expect(leaderTimeAfterSend('12:00', '09:30')).toBe('13:00');
  });

  it('never moves it past 20:00', () => {
    expect(leaderTimeAfterSend('19:30', '10:00')).toBe('20:00');
  });

  it('moves a leader time that is not a time', () => {
    expect(leaderTimeAfterSend('09:00', '')).toBe('10:00');
  });

  it('leaves it alone while the send time is not a time yet', () => {
    expect(leaderTimeAfterSend('', '10:00')).toBe('10:00');
  });
});

function db(result: { data: unknown; error: unknown } | Error) {
  const eq = vi.fn(() => ({
    maybeSingle: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  }));
  const from = vi.fn(() => ({ select: () => ({ eq }) }));
  return { admin: { from } as unknown as SupabaseClient, from, eq };
}

describe('morningBriefEnabled', () => {
  it('reads the workspace row by account id', async () => {
    const { admin, from, eq } = db({ data: { enabled: true }, error: null });
    expect(await morningBriefEnabled(admin, 'acc')).toBe(true);
    expect(from).toHaveBeenCalledWith('morning_brief_settings');
    expect(eq).toHaveBeenCalledWith('account_id', 'acc');
  });

  it('is off without a row, when off, or when the read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const r of [
      { data: null, error: null },
      { data: { enabled: false }, error: null },
      { data: null, error: { code: '42501', message: 'denied' } },
      new Error('network'),
    ])
      expect(await morningBriefEnabled(db(r).admin, 'acc')).toBe(false);
  });
});
