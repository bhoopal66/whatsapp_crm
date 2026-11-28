import { describe, expect, it } from 'vitest';

import type { CallMatrixRange } from './call-matrix';
import { callMatrixRange, isCallMatrixView } from './call-matrix-range';

const DUBAI = 'Asia/Dubai';
const BERLIN = 'Europe/Berlin';
const SANTIAGO = 'America/Santiago';
// 10:30 in Dubai, a Wednesday.
const NOW = new Date('2026-11-25T06:30:00Z');

type Args = Parameters<typeof callMatrixRange>;
function range(
  view: Args[0],
  asked?: Args[3],
  zone = DUBAI,
  now = NOW
): CallMatrixRange {
  const r = callMatrixRange(view, now, zone, asked);
  if (!r.ok) throw new Error(`refused: ${r.problem}`);
  return r.range;
}
const problem = (view: Args[0], asked: Args[3]) => {
  const r = callMatrixRange(view, NOW, DUBAI, asked);
  return r.ok ? null : r.problem;
};
const hours = (r: CallMatrixRange) =>
  (Date.parse(r.to) - Date.parse(r.from)) / 3_600_000;

describe('isCallMatrixView', () => {
  it('knows its views', () => {
    for (const v of ['day', 'week', 'month', 'custom'])
      expect(isCallMatrixView(v)).toBe(true);
    for (const v of ['year', 'Day', '', null, undefined, 1])
      expect(isCallMatrixView(v)).toBe(false);
  });
});

describe('the periods, Asia/Dubai', () => {
  it('is today by default, whole, against yesterday up to the same time', () => {
    const today = {
      view: 'day',
      from: '2026-11-24T20:00:00.000Z',
      to: '2026-11-25T20:00:00.000Z',
      timeZone: DUBAI,
      days: ['2026-11-25'],
      bucket: 'hour',
      today: '2026-11-25',
      running: true,
      previousFrom: '2026-11-23T20:00:00.000Z',
      previousTo: '2026-11-24T06:30:00.000Z',
    };
    expect(range('day')).toEqual(today);
    expect(range('day', { date: '' })).toEqual(today);
    expect(range('day', { date: '2026-11-25' })).toEqual(today);
  });

  it("is the zone's today, not UTC's", () => {
    const late = new Date('2026-11-25T20:30:00Z');
    expect(range('day', {}, DUBAI, late).days).toEqual(['2026-11-26']);
    expect(range('day', {}, DUBAI, late).today).toBe('2026-11-26');
    expect(range('day', {}, SANTIAGO, late).days).toEqual(['2026-11-25']);
  });

  it('is a past day whole, against the whole day before', () => {
    expect(range('day', { date: '2026-03-01' })).toMatchObject({
      from: '2026-02-28T20:00:00.000Z',
      to: '2026-03-01T20:00:00.000Z',
      running: false,
      today: '2026-11-25',
      previousFrom: '2026-02-27T20:00:00.000Z',
      previousTo: '2026-02-28T20:00:00.000Z',
    });
  });

  it('is the week from Monday to Sunday', () => {
    const week = range('week');
    expect(week).toMatchObject({
      from: '2026-11-22T20:00:00.000Z',
      to: '2026-11-29T20:00:00.000Z',
      bucket: 'hour',
      running: true,
      previousFrom: '2026-11-15T20:00:00.000Z',
      // Last Wednesday, 10:30.
      previousTo: '2026-11-18T06:30:00.000Z',
    });
    expect(week.days).toHaveLength(7);
    expect(week.days[0]).toBe('2026-11-23');
    expect(week.days[6]).toBe('2026-11-29');
    // Monday and Sunday are both in it; the next Monday is not.
    for (const date of ['2026-11-23', '2026-11-29'])
      expect(range('week', { date }).days).toEqual(week.days);
    expect(range('week', { date: '2026-11-30' }).days[0]).toBe('2026-11-30');
  });

  it('crosses the year with the week and the month', () => {
    expect(range('week', { date: '2027-01-01' }).days).toEqual([
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
      '2027-01-03',
    ]);
    expect(range('month', { date: '2026-01-15' })).toMatchObject({
      from: '2025-12-31T20:00:00.000Z',
      previousFrom: '2025-11-30T20:00:00.000Z',
      previousTo: '2025-12-31T20:00:00.000Z',
    });
    expect(range('month', { date: '2025-12-31' })).toMatchObject({
      from: '2025-11-30T20:00:00.000Z',
      to: '2025-12-31T20:00:00.000Z',
    });
  });

  it('is the calendar month, its ends and leap days included', () => {
    for (const [date, length, last] of [
      ['2026-01-31', 31, '2026-01-31'],
      ['2026-02-28', 28, '2026-02-28'],
      ['2028-02-29', 29, '2028-02-29'],
      ['2026-04-30', 30, '2026-04-30'],
    ] as const) {
      const month = range('month', { date });
      expect(month.bucket).toBe('day');
      expect(month.days).toHaveLength(length);
      expect(month.days[0]).toBe(`${date.slice(0, 7)}-01`);
      expect(month.days.at(-1)).toBe(last);
    }
    expect(range('day', { date: '2028-02-29' }).to).toBe(
      range('day', { date: '2028-03-01' }).from
    );
  });

  it('compares a running month with the last one as far in, never past it', () => {
    expect(range('month')).toMatchObject({
      from: '2026-10-31T20:00:00.000Z',
      to: '2026-11-30T20:00:00.000Z',
      running: true,
      previousFrom: '2026-09-30T20:00:00.000Z',
      previousTo: '2026-10-25T06:30:00.000Z',
    });
    // 31 March against a February of 28 days: all of it.
    const march = range('month', {}, DUBAI, new Date('2026-03-31T06:30:00Z'));
    expect(march.previousFrom).toBe('2026-01-31T20:00:00.000Z');
    expect(march.previousTo).toBe(march.from);
  });

  it('leaves at least a second to compare with at midnight itself', () => {
    const midnight = new Date('2026-11-24T20:00:00Z');
    expect(range('day', {}, DUBAI, midnight)).toMatchObject({
      running: true,
      days: ['2026-11-25'],
      previousFrom: '2026-11-23T20:00:00.000Z',
      previousTo: '2026-11-23T20:00:01.000Z',
    });
    // The end is the next day's: the period is over.
    expect(range('day', { date: '2026-11-24' }, DUBAI, midnight).running).toBe(
      false
    );
  });

  it('takes a day still to come', () => {
    expect(range('day', { date: '2027-05-01' })).toMatchObject({
      days: ['2027-05-01'],
      today: '2026-11-25',
      running: false,
      previousFrom: '2027-04-29T20:00:00.000Z',
      previousTo: '2027-04-30T20:00:00.000Z',
    });
  });
});

describe('custom days', () => {
  it('takes both ends, against as many days before', () => {
    expect(
      range('custom', { from: '2026-10-01', to: '2026-10-03' })
    ).toMatchObject({
      view: 'custom',
      from: '2026-09-30T20:00:00.000Z',
      to: '2026-10-03T20:00:00.000Z',
      days: ['2026-10-01', '2026-10-02', '2026-10-03'],
      bucket: 'day',
      running: false,
      previousFrom: '2026-09-27T20:00:00.000Z',
      previousTo: '2026-09-30T20:00:00.000Z',
    });
  });

  it('cuts the days before while it holds now', () => {
    expect(
      range('custom', { from: '2026-11-24', to: '2026-11-27' })
    ).toMatchObject({
      running: true,
      previousFrom: '2026-11-19T20:00:00.000Z',
      previousTo: '2026-11-21T06:30:00.000Z',
    });
  });

  it('spans at most 92 days', () => {
    const most = range('custom', { from: '2026-01-01', to: '2026-04-02' });
    expect(most.days).toHaveLength(92);
    expect(problem('custom', { from: '2026-01-01', to: '2026-04-03' })).toBe(
      'span'
    );
  });

  it('needs both, in order', () => {
    expect(problem('custom', {})).toBe('missing');
    expect(problem('custom', { from: '2026-10-01', to: '' })).toBe('missing');
    expect(problem('custom', { from: null, to: '2026-10-01' })).toBe('missing');
    expect(problem('custom', { from: '2026-10-03', to: '2026-10-01' })).toBe(
      'order'
    );
    // `date` says nothing about a custom period.
    expect(problem('custom', { date: '2026-10-01' })).toBe('missing');
  });
});

describe('garbage dates', () => {
  const BAD = [
    'yesterday',
    '2026-02-29',
    '2026-02-30',
    '2026-13-01',
    '2026-00-10',
    '2026-1-1',
    '2026-11-25T00:00',
    ' 2026-11-25',
    '0001-01-01',
    '1969-12-31',
    '9999-12-31',
  ];
  it.each(BAD)('refuses %j', (bad) => {
    for (const view of ['day', 'week', 'month'] as const)
      expect(problem(view, { date: bad })).toBe('date');
    expect(problem('custom', { from: bad, to: '2026-11-25' })).toBe('date');
    expect(problem('custom', { from: '2026-11-25', to: bad })).toBe('date');
  });
});

describe('clocks changing', () => {
  it('Europe/Berlin: 23 and 25 hours', () => {
    const spring = range('day', { date: '2026-03-29' }, BERLIN);
    expect(spring).toMatchObject({
      from: '2026-03-28T23:00:00.000Z',
      to: '2026-03-29T22:00:00.000Z',
    });
    expect(hours(spring)).toBe(23);
    const autumn = range('day', { date: '2026-10-25' }, BERLIN);
    expect(autumn).toMatchObject({
      from: '2026-10-24T22:00:00.000Z',
      to: '2026-10-25T23:00:00.000Z',
    });
    expect(hours(autumn)).toBe(25);
    const week = range('week', { date: '2026-10-25' }, BERLIN);
    expect(week.days).toHaveLength(7);
    expect(hours(week)).toBe(7 * 24 + 1);
    expect(range('month', { date: '2026-03-01' }, BERLIN).days).toHaveLength(
      31
    );
  });

  it('America/Santiago: no midnight in September, 25 hours in April', () => {
    // Clocks go from 24:00 on the 5th to 01:00 on the 6th.
    const spring = range('day', { date: '2026-09-06' }, SANTIAGO);
    expect(spring).toMatchObject({
      from: '2026-09-06T04:00:00.000Z',
      to: '2026-09-07T03:00:00.000Z',
      days: ['2026-09-06'],
    });
    expect(hours(spring)).toBe(23);
    // The day before ends where it starts.
    expect(range('day', { date: '2026-09-05' }, SANTIAGO)).toMatchObject({
      from: '2026-09-05T04:00:00.000Z',
      to: spring.from,
    });
    expect(range('day', { date: '2026-09-07' }, SANTIAGO).previousFrom).toBe(
      spring.from
    );
    expect(
      range('custom', { from: '2026-09-06', to: '2026-09-08' }, SANTIAGO).from
    ).toBe(spring.from);
    // 24:00 on 4 April is 23:00 again.
    expect(hours(range('day', { date: '2026-04-04' }, SANTIAGO))).toBe(25);
  });

  it('compares the morning of a changed day with as long of the day before', () => {
    // 10:30 in Berlin on the 23-hour day: 9.5 hours in.
    expect(
      range('day', {}, BERLIN, new Date('2026-03-29T08:30:00Z'))
    ).toMatchObject({
      running: true,
      previousFrom: '2026-03-27T23:00:00.000Z',
      previousTo: '2026-03-28T08:30:00.000Z',
    });
    // Late on the 25-hour day: all of the 24 hours before, no more.
    const autumn = range('day', {}, BERLIN, new Date('2026-10-25T22:30:00Z'));
    expect(autumn.running).toBe(true);
    expect(autumn.previousTo).toBe(autumn.from);
  });
});
