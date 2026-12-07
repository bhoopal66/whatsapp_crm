import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { cachedQuery, clearClientCache } from '@/lib/client-cache';
import { fetchWorkspaceMembers } from './fetch-workspace-members';

type Answer = { data: unknown; error: { message: string } | null };

/** A client whose `profiles` read gives the next queued answer. */
function fakeDb(answers: Answer[]) {
  const calls: { table: string; account: unknown; order: string }[] = [];
  const db = {
    from: (table: string) => ({
      select: () => ({
        eq: (_col: string, account: unknown) => ({
          order: (order: string) => {
            calls.push({ table, account, order });
            return Promise.resolve(answers.shift());
          },
        }),
      }),
    }),
  } as unknown as SupabaseClient;
  return { db, calls };
}

const row = (user_id: string, account_role: string) => ({
  id: `p-${user_id}`,
  user_id,
  full_name: user_id,
  email: `${user_id}@example.test`,
  account_role,
});

afterEach(() => {
  clearClientCache();
  vi.restoreAllMocks();
});

describe('fetchWorkspaceMembers', () => {
  it("reads the account's profiles by name and leaves bank guests out", async () => {
    const { db, calls } = fakeDb([
      {
        data: [row('a', 'agent'), row('g', 'bank_guest'), row('o', 'owner')],
        error: null,
      },
    ]);
    const members = await fetchWorkspaceMembers(db, 'acct-1');
    expect(members.map((m) => m.user_id)).toEqual(['a', 'o']);
    expect(calls).toEqual([
      { table: 'profiles', account: 'acct-1', order: 'full_name' },
    ]);
  });

  it('answers an empty list only when the read really found nobody', async () => {
    const { db } = fakeDb([{ data: null, error: null }]);
    await expect(fetchWorkspaceMembers(db, 'acct-1')).resolves.toEqual([]);
  });

  it('throws on a failed read instead of answering []', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db } = fakeDb([{ data: null, error: { message: 'timeout' } }]);
    await expect(fetchWorkspaceMembers(db, 'acct-1')).rejects.toEqual({
      message: 'timeout',
    });
  });

  // The bug: a failed read answered [], the shared cache kept it, and
  // every screen read "nobody works here" for the whole TTL.
  it('a failed read is asked again, a good one is kept', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, calls } = fakeDb([
      { data: null, error: { message: 'timeout' } },
      { data: [row('a', 'agent')], error: null },
    ]);
    const read = () =>
      cachedQuery('members:acct-1', 60_000, () =>
        fetchWorkspaceMembers(db, 'acct-1')
      ).catch(() => []);

    expect(await read()).toEqual([]);
    expect((await read()).map((m) => m.user_id)).toEqual(['a']);
    expect((await read()).map((m) => m.user_id)).toEqual(['a']);
    expect(calls).toHaveLength(2);
  });
});
