import { describe, expect, it } from 'vitest';

import { missedBadge } from './missed-tasks';

describe('missedBadge', () => {
  it('names the holder of an open task and who did a done one', () => {
    expect(missedBadge({ status: 'open', name: 'Sara' })).toEqual({
      key: 'taskOpenBy',
      name: 'Sara',
    });
    expect(missedBadge({ status: 'done', name: 'Sara' }).key).toBe(
      'taskDoneBy'
    );
  });

  // A hidden person (449) may have ticked it off without ringing.
  it('says no more than open or done when it has no name', () => {
    expect(missedBadge({ status: 'open', name: null }).key).toBe('taskOpen');
    expect(missedBadge({ status: 'done', name: null }).key).toBe('taskDone');
    expect(missedBadge({ status: 'cancelled', name: null }).key).toBe(
      'taskDone'
    );
  });
});
