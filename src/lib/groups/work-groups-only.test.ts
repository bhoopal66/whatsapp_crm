import { describe, expect, it } from 'vitest';

import { workGroupsOnly, type GroupListItem } from './ui';

const item = (id: string, kind: GroupListItem['kind']) =>
  ({ id, kind }) as GroupListItem;

describe('workGroupsOnly', () => {
  it('drops submission groups and keeps the order of work groups', () => {
    const list = [
      item('w1', 'group'),
      item('s1', 'submission'),
      item('w2', 'group'),
    ];
    expect(workGroupsOnly(list).map((g) => g.id)).toEqual(['w1', 'w2']);
  });
  it('is empty when every group is a submission group', () => {
    expect(workGroupsOnly([item('s1', 'submission')])).toEqual([]);
  });
});
