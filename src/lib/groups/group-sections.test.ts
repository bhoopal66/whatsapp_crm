import { describe, expect, it } from 'vitest';

import { GROUP_SECTIONS, groupsRead, inSection, parseGroupList } from './ui';

// The Work groups page in two sections: "Work groups" and "Funded or
// unfunded" (a customer in the group waits for either).
const list = parseGroupList({
  groups: [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B', not_funded: true, has_new: true },
    { id: 'c', name: 'C', not_funded: 'yes' },
  ],
});
const ids = (section: (typeof GROUP_SECTIONS)[number]) =>
  inSection(list, section).map((g) => g.id);

describe('inSection', () => {
  it('lists a waiting group under "Funded or unfunded" only', () => {
    expect(ids('waiting')).toEqual(['b']);
    expect(ids('work')).toEqual(['a', 'c']);
  });

  it('tells of new messages there until the group is read', () => {
    const news = (groups: typeof list) =>
      groups.filter((g) => g.has_new).map((g) => g.id);
    expect(news(list)).toEqual(['b']);
    expect(news(groupsRead(list, new Set(['a'])))).toEqual(['b']);
    expect(news(groupsRead(list, new Set(['b'])))).toEqual([]);
    // Read, not moved.
    expect(inSection(groupsRead(list, new Set(['b'])), 'waiting')).toHaveLength(
      1
    );
  });

  it('leaves no group out and shows none twice', () => {
    expect(GROUP_SECTIONS.flatMap(ids).sort()).toEqual(['a', 'b', 'c']);
  });
});
