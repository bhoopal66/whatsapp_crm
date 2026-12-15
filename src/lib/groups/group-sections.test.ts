import { describe, expect, it } from 'vitest';

import { GROUP_SECTIONS, inSection, parseGroupList } from './ui';

// The Work groups page in two sections: "Work groups" and "Funded or
// unfunded" (a customer in the group waits for either).
const list = parseGroupList({
  groups: [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B', not_funded: true },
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

  it('leaves no group out and shows none twice', () => {
    expect(GROUP_SECTIONS.flatMap(ids).sort()).toEqual(['a', 'b', 'c']);
  });
});
