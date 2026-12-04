import { describe, expect, it } from 'vitest';

import { CALL_MATRIX_FIXTURE as M } from './call-matrix.fixture';
import {
  clockMinutes,
  daysAfter,
  median,
  nextWorkTimesSort,
  parseCallWorkTimes,
  workTimesCsv,
  workTimesRows,
  WORK_TIMES_SORT,
  type CallWorkDay,
  type CallWorkTimes,
} from './call-work-times';

const [A, B, C] = M.people;
const RANGE = {
  days: ['2026-11-23', '2026-11-24', '2026-11-25'],
  timeZone: 'Asia/Dubai',
  today: '2026-11-24',
};

const day = (
  userId: string,
  date: string,
  first: string,
  last: string,
  more: Partial<CallWorkDay> = {}
): CallWorkDay => ({
  userId,
  day: date,
  firstAt: `${date}T${first}:00.000Z`,
  lastAt: `${date}T${last}:00.000Z`,
  lastEnd: `${date}T${last}:00.000Z`,
  calls: 2,
  internal: 0,
  ...more,
});

describe('parseCallWorkTimes', () => {
  it('reads the rows, times as ISO', () => {
    expect(
      parseCallWorkTimes({
        scope: 'team',
        days: [
          [
            A.userId,
            '2026-11-23',
            '2026-11-23T05:02:00+00:00',
            '2026-11-23T18:47:00+04:00',
            '2026-11-23T14:55:00+00:00',
            '41',
            3,
          ],
        ],
      })
    ).toEqual({
      scope: 'team',
      days: [
        {
          userId: A.userId,
          day: '2026-11-23',
          firstAt: '2026-11-23T05:02:00.000Z',
          lastAt: '2026-11-23T14:47:00.000Z',
          lastEnd: '2026-11-23T14:55:00.000Z',
          calls: 41,
          internal: 3,
        },
      ],
    });
  });

  it('is null for anything but the object, and for an unknown scope', () => {
    for (const bad of [null, 'x', [], 7, { days: [] }, { scope: 'all' }])
      expect(parseCallWorkTimes(bad)).toBeNull();
    expect(parseCallWorkTimes({ scope: 'self' })).toEqual({
      scope: 'self',
      days: [],
    });
  });

  it('leaves out a row it cannot read and mends one that is off', () => {
    const at = '2026-11-23T05:00:00Z';
    const later = '2026-11-23T09:00:00Z';
    const parsed = parseCallWorkTimes({
      scope: 'workspace',
      days: [
        'nope',
        [null, '2026-11-23', at, later, later, 1, 0],
        [A.userId, '23/11/2026', at, later, later, 1, 0],
        [A.userId, '2026-11-23', 'soon', later, later, 1, 0],
        // The last call before the first one.
        [A.userId, '2026-11-23', later, at, later, 1, 0],
        // An end before the last start, no count, more internal than calls.
        [B.userId, '2026-11-23', at, later, at, 0, 5],
      ],
    });
    expect(parsed?.days).toEqual([
      {
        userId: B.userId,
        day: '2026-11-23',
        firstAt: '2026-11-23T05:00:00.000Z',
        lastAt: '2026-11-23T09:00:00.000Z',
        lastEnd: '2026-11-23T09:00:00.000Z',
        calls: 1,
        internal: 1,
      },
    ]);
  });
});

describe('clockMinutes and median', () => {
  it('reads the clock of the zone, on the next local day too', () => {
    expect(clockMinutes('2026-11-23T05:02:00Z', 'Asia/Dubai')).toBe(9 * 60 + 2);
    expect(clockMinutes('2026-11-23T21:30:00Z', 'Asia/Dubai')).toBe(90);
    expect(clockMinutes('2026-11-23T05:02:00Z', 'UTC')).toBe(5 * 60 + 2);
  });

  it('counts the local days an end falls after its day', () => {
    // 19:50Z on the 23rd is 23:50 in Dubai; 20:20Z is 00:20 on the 24th.
    expect(daysAfter('2026-11-23', '2026-11-23T19:50:00Z', 'Asia/Dubai')).toBe(
      0
    );
    expect(daysAfter('2026-11-23', '2026-11-23T20:20:00Z', 'Asia/Dubai')).toBe(
      1
    );
    expect(daysAfter('2026-11-23', '2026-11-23T20:20:00Z', 'UTC')).toBe(0);
    expect(daysAfter('2026-11-30', '2026-12-01T21:00:00Z', 'Asia/Dubai')).toBe(
      2
    );
    // Never negative, whatever the row says.
    expect(daysAfter('2026-11-24', '2026-11-23T05:00:00Z', 'Asia/Dubai')).toBe(
      0
    );
  });

  it('takes the middle value', () => {
    expect(median([])).toBeNull();
    expect(median([540])).toBe(540);
    expect(median([600, 540, 900])).toBe(600);
    expect(median([540, 545])).toBe(543);
  });
});

describe('workTimesRows', () => {
  const times: CallWorkTimes = {
    scope: 'workspace',
    days: [
      // A: 09:00 and 09:30 in Dubai, last calls 18:00 and 17:00.
      day(A.userId, '2026-11-23', '05:00', '14:00', { calls: 10, internal: 2 }),
      day(A.userId, '2026-11-24', '05:30', '13:00', { calls: 5, internal: 1 }),
      // B: one day, 08:15 to 19:45.
      day(B.userId, '2026-11-24', '04:15', '15:45'),
      // Outside the period, and somebody who is not listed.
      day(A.userId, '2026-11-30', '01:00', '02:00'),
      day('someone-else', '2026-11-23', '01:00', '02:00'),
    ],
  };

  it('gives every listed person a row, with their days and usual times', () => {
    const rows = workTimesRows([A, B, C], times, RANGE);
    expect(rows.map((r) => r.person.userId)).toEqual(
      [A, B, C]
        .slice()
        .sort((x, y) => (x.name! < y.name! ? -1 : 1))
        .map((p) => p.userId)
    );
    const a = rows.find((r) => r.person === A)!;
    expect([...a.days.keys()]).toEqual(['2026-11-23', '2026-11-24']);
    expect([a.active, a.calls, a.internal]).toEqual([2, 15, 3]);
    expect([a.usualFirst, a.usualLast]).toEqual([9 * 60 + 15, 17 * 60 + 30]);
    const c = rows.find((r) => r.person === C)!;
    expect([c.active, c.calls, c.usualFirst, c.usualLast]).toEqual([
      0,
      0,
      null,
      null,
    ]);
  });

  it('sorts by a time either way, people without calls last', () => {
    const order = (key: 'first' | 'last', desc: boolean) =>
      workTimesRows([A, B, C], times, RANGE, { key, desc }).map(
        (r) => r.person
      );
    expect(order('first', false)).toEqual([B, A, C]);
    expect(order('first', true)).toEqual([A, B, C]);
    expect(order('last', false)).toEqual([A, B, C]);
    expect(order('last', true)).toEqual([B, A, C]);
  });

  it('moves between the sorts as headings are pressed', () => {
    const first = nextWorkTimesSort(WORK_TIMES_SORT, 'first');
    expect(first).toEqual({ key: 'first', desc: false });
    expect(nextWorkTimesSort(first, 'first')).toEqual({
      key: 'first',
      desc: true,
    });
    expect(nextWorkTimesSort(first, 'name')).toEqual(WORK_TIMES_SORT);
  });

  it('writes a line per person and day up to today, empty without calls', () => {
    const { header, rows } = workTimesCsv(
      workTimesRows([A, C], times, RANGE),
      RANGE,
      {
        person: 'Employee',
        extension: 'Extension',
        team: 'Team',
        day: 'Day',
        first: 'First call',
        last: 'Last call',
        finished: 'Finished',
        calls: 'Calls',
        internal: 'Internal calls',
        unnamed: 'Unnamed person',
        teamName: (id) => (id ? 'Sales' : ''),
        time: (iso) => iso.slice(11, 16),
      }
    );
    expect(header).toHaveLength(9);
    // Two people, two days: the 25th is after today.
    expect(rows).toHaveLength(4);
    const own = rows.filter((r) => r[0] === A.name);
    expect(own[0].slice(3)).toEqual([
      '2026-11-23',
      '05:00',
      '14:00',
      '14:00',
      10,
      2,
    ]);
    const none = rows.filter((r) => r[0] === C.name);
    expect(none[0].slice(3)).toEqual(['2026-11-23', '', '', '', 0, 0]);
  });

  it('writes the day of an end that fell after midnight', () => {
    const late: CallWorkTimes = {
      scope: 'workspace',
      days: [
        // 23:50 in Dubai, ended 00:20 the next day.
        day(A.userId, '2026-11-23', '05:00', '19:50', {
          lastEnd: '2026-11-23T20:20:00.000Z',
        }),
      ],
    };
    const { rows } = workTimesCsv(workTimesRows([A], late, RANGE), RANGE, {
      person: 'Employee',
      extension: 'Extension',
      team: 'Team',
      day: 'Day',
      first: 'First call',
      last: 'Last call',
      finished: 'Finished',
      calls: 'Calls',
      internal: 'Internal calls',
      unnamed: 'Unnamed person',
      teamName: () => '',
      time: (iso) => iso.slice(11, 16),
    });
    expect(rows[0].slice(3, 7)).toEqual([
      '2026-11-23',
      '05:00',
      '19:50',
      '2026-11-24 20:20',
    ]);
  });
});
