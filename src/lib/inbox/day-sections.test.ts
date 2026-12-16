import { describe, expect, it } from 'vitest';

import { daySectionOf, daySectionStarts } from './day-sections';

// Local midnight of 16 Dec 2026, as the list computes `today`.
const TODAY = new Date(2026, 11, 16).getTime();
const at = (daysAgo: number, hour = 12) =>
  new Date(new Date(2026, 11, 16 - daysAgo, hour).getTime()).toISOString();

describe('daySectionOf', () => {
  it('buckets by local calendar day', () => {
    expect(daySectionOf(at(0, 0), TODAY)).toBe('today');
    expect(daySectionOf(at(0, 23), TODAY)).toBe('today');
    expect(daySectionOf(at(1, 23), TODAY)).toBe('yesterday');
    expect(daySectionOf(at(1, 0), TODAY)).toBe('yesterday');
    expect(daySectionOf(at(2), TODAY)).toBe('week');
    expect(daySectionOf(at(7, 0), TODAY)).toBe('week');
    expect(daySectionOf(at(8), TODAY)).toBe('older');
    expect(daySectionOf(null, TODAY)).toBe('older');
    expect(daySectionOf('not a date', TODAY)).toBe('older');
  });
});

describe('daySectionStarts', () => {
  const row = (id: string, daysAgo: number | null, lead = false) => ({
    id,
    last_message_at: daysAgo === null ? null : at(daysAgo),
    lead,
  });

  it('starts a heading at the first row and at each change', () => {
    const rows = [
      row('a', 0),
      row('b', 0),
      row('c', 1),
      row('d', 3),
      row('e', 5),
      row('f', 40),
      row('g', null),
    ];
    expect([...daySectionStarts(rows, () => false, TODAY)]).toEqual([
      ['a', 'today'],
      ['c', 'yesterday'],
      ['d', 'week'],
      ['f', 'older'],
    ]);
  });

  it('gives the leading group no heading, whatever its time', () => {
    const rows = [
      row('hot', 30, true),
      row('pinned', 0, true),
      row('a', 0),
      row('b', 1),
    ];
    expect([...daySectionStarts(rows, (r) => r.lead, TODAY)]).toEqual([
      ['a', 'today'],
      ['b', 'yesterday'],
    ]);
  });

  it('a leading row later in the list does not stop the headings', () => {
    const rows = [row('a', 0), row('x', 0, true), row('b', 2)];
    expect([...daySectionStarts(rows, (r) => r.lead, TODAY)]).toEqual([
      ['a', 'today'],
      ['b', 'week'],
    ]);
  });

  it('has nothing for an empty or all-leading list', () => {
    expect(daySectionStarts([], () => false, TODAY).size).toBe(0);
    expect(
      daySectionStarts([row('a', 0, true)], (r) => r.lead, TODAY).size
    ).toBe(0);
  });
});
