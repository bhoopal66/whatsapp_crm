import { describe, expect, it, vi } from 'vitest';

import { fakeSupabase } from './test-db';
import {
  GROUP_CONTACT_EMBED,
  loadReminders,
  matchingContactIds,
  SEARCH_CONTACT_MAX,
} from './view-refs';

/** A recording stand-in for the contacts query chain. */
function recorder(rows: unknown[]) {
  const calls: [string, ...unknown[]][] = [];
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'ilike', 'order', 'limit'])
    q[m] = (...a: unknown[]) => {
      calls.push([m, ...a]);
      return m === 'limit' ? Promise.resolve({ data: rows, error: null }) : q;
    };
  return { admin: { from: () => q } as never, calls };
}

describe('matchingContactIds', () => {
  it('counts only contacts that hold a submission group', async () => {
    const { admin, calls } = recorder([{ id: 'c1' }, { id: 'c2' }]);
    expect(await matchingContactIds(admin, 'acct', 'acme')).toEqual([
      'c1',
      'c2',
    ]);
    const select = calls.find((c) => c[0] === 'select');
    expect(String(select?.[1])).toContain(GROUP_CONTACT_EMBED);
    expect(GROUP_CONTACT_EMBED).toContain('!inner');
    expect(calls).toContainEqual(['limit', SEARCH_CONTACT_MAX]);
  });
});

describe('loadReminders', () => {
  const at = '2026-12-16T06:00:27Z';
  const since = '2026-12-01T06:00:00Z';
  const tables = {
    profiles: [
      { user_id: 'u1', account_id: 'acct', full_name: 'Sara' },
      { user_id: 'u2', account_id: 'acct', full_name: 'Omar' },
    ],
  };
  const visible = ['u1', 'gone'];
  const read = (rpc: Record<string, (args: object) => unknown>) =>
    loadReminders(
      fakeSupabase({ tables, rpc }) as never,
      fakeSupabase({
        tables: {},
        rpc: { visible_people_ids: () => visible },
      }) as never,
      'acct',
      'g1'
    );

  it('names who was reminded', async () => {
    const asked: object[] = [];
    expect(
      await read({
        to_submit_reminders: (args) => {
          asked.push(args);
          return [{ day: '2026-12-16', at, since, people: ['u1', 'gone'] }];
        },
      })
    ).toEqual([{ at, since, people: ['Sara', null] }]);
    expect(asked).toEqual([{ p_account: 'acct', p_group: 'g1' }]);
  });

  it('does not name somebody the caller may not see (449)', async () => {
    const rows = [{ day: '2026-12-16', at, since, people: ['u1', 'u2'] }];
    expect(await read({ to_submit_reminders: () => rows })).toEqual([
      { at, since, people: ['Sara', null] },
    ]);
  });

  it('is none when it cannot be read (before 442), never a failed chat', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await read({})).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
  });
});
