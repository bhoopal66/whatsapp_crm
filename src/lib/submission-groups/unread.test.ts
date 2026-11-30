import { describe, expect, it } from 'vitest';

import { countUnreadGroups } from './unread';

describe('countUnreadGroups', () => {
  it('counts groups with unread messages, not messages', () => {
    expect(
      countUnreadGroups([
        { group_id: 'g1', unread: 5 },
        { group_id: 'g2', unread: 1 },
      ])
    ).toBe(2);
  });
  it('leaves out groups with nothing unread', () => {
    expect(
      countUnreadGroups([
        { group_id: 'g1', unread: 0 },
        { group_id: 'g2', unread: 3 },
      ])
    ).toBe(1);
    expect(countUnreadGroups([])).toBe(0);
  });
  it('counts a repeated group once', () => {
    expect(
      countUnreadGroups([
        { group_id: 'g1', unread: 2 },
        { group_id: 'g1', unread: 4 },
      ])
    ).toBe(1);
  });
  it('skips malformed rows', () => {
    expect(
      countUnreadGroups([null, 'x', { group_id: 'g1' }, { unread: 2 }])
    ).toBe(0);
  });
  it('is null for an answer that is not a list', () => {
    expect(countUnreadGroups(null)).toBeNull();
    expect(countUnreadGroups(7)).toBeNull();
    expect(countUnreadGroups({ group_id: 'g1', unread: 1 })).toBeNull();
  });
});
