import { describe, expect, it } from 'vitest';
import { wantsFollowUp } from './follow-up';

describe('wantsFollowUp', () => {
  it('only for follow_up: true', () => {
    expect(wantsFollowUp({ conversation_id: 'c', follow_up: true })).toBe(true);
    expect(wantsFollowUp({ conversation_id: 'c', follow_up: 'true' })).toBe(
      false
    );
    expect(wantsFollowUp({ conversation_id: 'c' })).toBe(false);
    expect(wantsFollowUp(null)).toBe(false);
  });
});
