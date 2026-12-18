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
  const rpc = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  return { admin: { rpc } as unknown as SupabaseClient, rpc };
}

describe('morningBriefEnabled', () => {
  it('asks the service-role function by account id', async () => {
    const { admin, rpc } = db({ data: true, error: null });
    expect(await morningBriefEnabled(admin, 'acc')).toBe(true);
    expect(rpc).toHaveBeenCalledWith('morning_brief_enabled', {
      p_account: 'acc',
    });
  });

  it('is off without a row, when off, or when the read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const r of [
      { data: null, error: null },
      { data: false, error: null },
      { data: { enabled: true }, error: null },
      { data: null, error: { code: '42501', message: 'denied' } },
      new Error('network'),
    ])
      expect(await morningBriefEnabled(db(r).admin, 'acc')).toBe(false);
  });
});
