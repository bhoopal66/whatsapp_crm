import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { refusePersonalGroup } from './personal';

function client(result: { data: unknown; error: unknown }) {
  const b = {
    select: vi.fn(() => b),
    eq: vi.fn(() => b),
    maybeSingle: vi.fn(async () => result),
  };
  return { db: { from: vi.fn(() => b) } as unknown as SupabaseClient, b };
}

describe('refusePersonalGroup', () => {
  it('a row that says personal is 409 without a lookup', async () => {
    const { db } = client({ data: null, error: null });
    await expect(
      refusePersonalGroup(db, { id: 'g', personal_owner_id: 'P' })
    ).rejects.toMatchObject({ status: 409, code: 'personal_group_read_only' });
    expect(db.from).not.toHaveBeenCalled();
  });

  it('a company row passes without a lookup', async () => {
    const { db } = client({ data: null, error: null });
    await expect(
      refusePersonalGroup(db, { id: 'g', personal_owner_id: null })
    ).resolves.toBeUndefined();
    expect(db.from).not.toHaveBeenCalled();
  });

  it('looks the owner up when the row did not carry it', async () => {
    const personal = client({ data: { personal_owner_id: 'P' }, error: null });
    await expect(
      refusePersonalGroup(personal.db, { id: 'g' })
    ).rejects.toMatchObject({ status: 409 });
    expect(personal.b.eq).toHaveBeenCalledWith('id', 'g');
    const company = client({ data: { personal_owner_id: null }, error: null });
    await expect(
      refusePersonalGroup(company.db, { id: 'g' })
    ).resolves.toBeUndefined();
  });

  it('no row is 404, never a pass', async () => {
    const { db } = client({ data: null, error: null });
    await expect(refusePersonalGroup(db, { id: 'g' })).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
  });

  it('a failed read is 503', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db } = client({ data: null, error: { code: '57014' } });
    await expect(refusePersonalGroup(db, { id: 'g' })).rejects.toMatchObject({
      status: 503,
    });
  });
});
