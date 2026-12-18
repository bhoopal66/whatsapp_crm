import { describe, expect, it } from 'vitest';

import { leaderTimeAfterSend } from './settings';

describe('leaderTimeAfterSend', () => {
  it('leaves a leader time that is still after the send time', () => {
    expect(leaderTimeAfterSend('08:00', '10:00')).toBe('10:00');
    expect(leaderTimeAfterSend('11:59', '12:00')).toBe('12:00');
  });

  it('moves a leader time at the send time to an hour after it', () => {
    expect(leaderTimeAfterSend('10:00', '10:00')).toBe('11:00');
  });

  it('moves a leader time before the send time to an hour after it', () => {
    expect(leaderTimeAfterSend('11:45', '10:00')).toBe('12:45');
    expect(leaderTimeAfterSend('12:00', '09:30')).toBe('13:00');
  });

  it('never moves it past 20:00', () => {
    expect(leaderTimeAfterSend('19:30', '10:00')).toBe('20:00');
  });

  it('moves a leader time that is not a time', () => {
    expect(leaderTimeAfterSend('09:00', '')).toBe('10:00');
  });

  it('leaves it alone while the send time is not a time yet', () => {
    expect(leaderTimeAfterSend('', '10:00')).toBe('10:00');
  });
});
