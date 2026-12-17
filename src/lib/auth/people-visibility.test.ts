import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { maySee, onlyVisible, visiblePeople } from './people-visibility';

const db = (answer: { data: unknown; error: unknown }) => {
  const rpc = vi.fn(async () => answer);
  return { rpc, client: { rpc } as unknown as SupabaseClient };
};

describe('visiblePeople', () => {
  it('answers the ids of visible_people_ids() in lower case', async () => {
    const { rpc, client } = db({ data: ['AB-1', 'cd-2'], error: null });
    const seen = await visiblePeople(client);
    expect(rpc).toHaveBeenCalledWith('visible_people_ids');
    expect([...seen]).toEqual(['ab-1', 'cd-2']);
    expect(maySee(seen, 'Ab-1')).toBe(true);
    expect(maySee(seen, 'ef-3')).toBe(false);
  });

  it('throws when the call fails or answers no list', async () => {
    await expect(
      visiblePeople(db({ data: null, error: { message: 'down' } }).client)
    ).rejects.toThrow('down');
    await expect(
      visiblePeople(db({ data: null, error: null }).client)
    ).rejects.toThrow();
  });
});

it('onlyVisible drops the entry of a person who is hidden', () => {
  const names = new Map([
    ['AB-1', 'Sara'],
    ['ef-3', 'Omar'],
  ]);
  expect([...onlyVisible(names, new Set(['ab-1']))]).toEqual([
    ['AB-1', 'Sara'],
  ]);
});
