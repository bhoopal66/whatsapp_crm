import { describe, expect, it } from 'vitest';

import { FAIR_PAGE, fairDueRows } from './fair';

const due = (account_id: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    account_id,
    id: `${account_id}${i}`,
  }));
const take = async (rows: { account_id: string; id: string }[]) =>
  (
    await fairDueRows(async (excluded) =>
      rows.filter((r) => !excluded.includes(r.account_id)).slice(0, FAIR_PAGE)
    )
  ).map((r) => r.id);
const count = (ids: string[], account: string) =>
  ids.filter((id) => id.startsWith(account)).length;

describe('fairDueRows', () => {
  it('fills the free slots with the account that has more, the other first', async () => {
    const ids = await take([...due('a', 50), ...due('b', 1)]);
    expect(ids.slice(0, 4)).toEqual(['a0', 'b0', 'a1', 'a2']);
    expect(count(ids, 'a')).toBe(49);
    expect(count(ids, 'b')).toBe(1);
  });

  it('shares the page round robin while both have rows', async () => {
    const ids = await take([...due('a', 200), ...due('b', 200)]);
    expect(ids).toHaveLength(FAIR_PAGE);
    expect(ids.slice(0, 4)).toEqual(['a0', 'b0', 'a1', 'b1']);
    expect(count(ids, 'a')).toBe(25);
  });

  it('gives every account its first row, and stops when nobody has any', async () => {
    const many = Array.from({ length: 60 }, (_, i) => due(`x${i}-`, 1)).flat();
    expect(await take(many)).toHaveLength(60);
    expect(await take([...due('a', 3), ...due('b', 2)])).toEqual([
      'a0',
      'b0',
      'a1',
      'b1',
      'a2',
    ]);
    expect(await take([])).toEqual([]);
  });
});
