import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { morningBriefEnabled } from './settings';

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
