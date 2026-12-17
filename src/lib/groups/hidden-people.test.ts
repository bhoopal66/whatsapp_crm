import { describe, expect, it } from 'vitest';

import { namelessSenderKey, reasonKey } from './group-page';
import { baseManagers, managerSaveBody } from './manager-set';
import { createErrorKey, managerChoices } from './ui';

// People the viewer may not see (migration 449).
describe('a hidden group manager', () => {
  const staff = [{ id: 'a', name: 'Sara' }];
  const managers = [
    { userId: 'maker', name: '', isCreator: true },
    { userId: 'a', name: 'Sara', isCreator: false },
    { userId: 'hidden', name: '', isCreator: false },
  ];

  it('is a choice to keep or untick, and nobody else hidden is', () => {
    expect(managerChoices(staff, managers, 'Colleague')).toEqual([
      { id: 'a', name: 'Sara' },
      { id: 'hidden', name: 'Colleague' },
    ]);
    expect(managerChoices(staff, managers.slice(0, 2), 'Colleague')).toEqual(
      staff
    );
  });

  it('stays on the group when another manager is added', () => {
    const selected = [...baseManagers(managers), 'b'];
    expect(managerSaveBody(managers, selected).userIds).toEqual([
      'a',
      'hidden',
      'b',
    ]);
  });

  it('has a sentence for a refused hidden pick', () => {
    expect(reasonKey('not_visible')).toBe('not_visible');
    expect(createErrorKey('not_visible')).toBe('not_visible');
  });
});

describe('namelessSenderKey', () => {
  it('says colleague only where a person is recorded', () => {
    const key = (direction: 'in' | 'out', sender_user_id?: string) =>
      namelessSenderKey({ direction, sender_user_id }, 'me');
    expect(key('out', 'hidden')).toBe('colleague');
    expect(key('in', 'hidden')).toBe('colleague');
    expect(key('out')).toBe('yourNumber');
    expect(key('out', 'me')).toBe('yourNumber');
    expect(key('in')).toBe('someone');
  });
});
