import { describe, expect, it } from 'vitest';

import {
  foldReminders,
  isReminder,
  reminderOfEvent,
  withReminders,
  type ToSubmitReminder,
} from './reminder-line';

const at = (day: number, hour = 6) =>
  new Date(Date.UTC(2026, 11, day, hour)).toISOString();
const reminder = (day: number): ToSubmitReminder => ({
  at: at(day),
  since: at(1),
  people: ['Sara'],
});

describe('a reminder in a customer’s chat', () => {
  it('names who got it, and leaves a gap for someone who is gone', () => {
    expect(
      reminderOfEvent(
        {
          created_at: at(5),
          details: { since: at(1), bank: 'WIO', people: ['u1', 'u2'] },
        },
        (id) => (id === 'u1' ? 'Sara' : null)
      )
    ).toEqual({
      at: at(5),
      since: at(1),
      bank: 'WIO',
      people: ['Sara', null],
    });
  });

  it('shows even a row it cannot read whole', () => {
    expect(
      reminderOfEvent({ created_at: at(5), details: null }, () => null)
    ).toEqual({ at: at(5), since: at(5), bank: null, people: [] });
  });
});

describe('a run of reminders', () => {
  // c1, c2: cases; anything else is a message.
  const fold = (line: string) =>
    foldReminders(line.split(' '), (s) => (/^c/.test(s) ? s : null)).map(
      ({ item, earlier }) => (earlier ? `${item}+${earlier}` : item)
    );

  it('keeps each case’s newest and counts the rest', () => {
    expect(fold('c1 c1 c1')).toEqual(['c1+2']);
    expect(fold('c1 c2 c1 c2')).toEqual(['c1+1', 'c2+1']);
  });

  it('starts again after a message', () => {
    expect(fold('c1 c1 m c1')).toEqual(['c1+1', 'm', 'c1']);
    expect(fold('m c1 m')).toEqual(['m', 'c1', 'm']);
  });
});

describe('a group’s messages with its reminders', () => {
  const message = (id: string, day: number, hour?: number) => ({
    id,
    created_at: at(day, hour),
  });
  const shown = (...args: Parameters<typeof withReminders>) =>
    withReminders(...args).map((item) =>
      isReminder(item)
        ? `reminder ${item.created_at.slice(8, 10)}+${item.earlier}`
        : (item as { id?: string }).id
    );

  it('puts each by its time, the messages in their own order', () => {
    expect(
      shown(
        [message('a', 2), message('late', 1), message('b', 5)],
        [reminder(6), reminder(3), reminder(4)],
        false
      )
    ).toEqual(['a', 'late', 'reminder 04+1', 'b', 'reminder 06+0']);
  });

  it('holds one back while the messages around it are not loaded', () => {
    const list = [message('a', 4)];
    const all = [reminder(2), reminder(5)];
    expect(shown(list, all, true)).toEqual(['a', 'reminder 05+0']);
    expect(shown(list, all, false)).toEqual([
      'reminder 02+0',
      'a',
      'reminder 05+0',
    ]);
  });

  it('shows them in a group nobody wrote in', () => {
    expect(shown([], [reminder(2), reminder(3)], false)).toEqual([
      'reminder 03+1',
    ]);
  });
});
