import { describe, expect, it } from 'vitest';

import { buildCsv } from '@/lib/csv/build';
import {
  CALL_MATRIX_FIXTURE as M,
  TEAM_A,
  TEAM_B,
} from './call-matrix.fixture';
import {
  callMatrixQuery,
  callReportSearch,
  latestGate,
  periodDays,
  periodLabel,
  readCallReportParams,
  shiftPeriod,
  slotInstants,
} from './call-matrix-params';
import {
  callBoards,
  callKpis,
  changeRatio,
  dailyTrend,
  formatMinutes,
  heatStep,
  heatTop,
  matrixCsv,
  matrixView,
  perDay,
  perPerson,
  sortRows,
  weekdayHourGrid,
} from './call-matrix-view';

const read = (qs: string) => {
  const q = new URLSearchParams(qs);
  return readCallReportParams((k) => q.get(k));
};
const D = read('');
const names = (v: ReturnType<typeof matrixView>) =>
  v.groups.flatMap((g) => g.rows.map((r) => r.person!.name));

describe('URL', () => {
  it('reads what it writes and drops garbage', () => {
    const qs = `tab=week&date=2026-11-24&team=${TEAM_A}&metric=talk&rows=teams&by=hour&q=ah&sort=-h9&hours=all`;
    expect(callReportSearch(read(qs))).toBe(qs);
    expect(
      read(
        'tab=x&date=2026-02-30&team=1;drop&metric=no&rows=&by=q&sort=-zz&hours=9'
      )
    ).toEqual(D);
    expect(callReportSearch(D)).toBe('');
    expect(read('tab=custom&from=2026-11-01&to=2026-10-01').from).toBeNull();
    expect(read('period=week').tab).toBe('analysis');
    expect(callMatrixQuery(read('tab=custom'), 'UTC')).toBeNull();
    expect(callMatrixQuery(read('date=2026-11-24'), 'UTC')).toBe(
      'view=day&date=2026-11-24&tz=UTC'
    );
  });
});

describe('periods', () => {
  it('moves by day, week and month', () => {
    expect(periodDays('week', '2026-11-25')).toEqual([
      '2026-11-23',
      '2026-11-29',
    ]);
    expect(periodDays('month', '2026-02-10')).toEqual([
      '2026-02-01',
      '2026-02-28',
    ]);
    expect(shiftPeriod('month', '2026-03-31', -1)).toBe('2026-02-01');
    expect(shiftPeriod('week', '2026-11-25', 1)).toBe('2026-11-30');
    expect(periodLabel('month', '2026-11-01', '2026-11-30', 'en')).toBe(
      'November 2026'
    );
    expect(slotInstants('2026-11-24', '2026-11-24', 9, 'Asia/Dubai')).toEqual({
      from: '2026-11-24T05:00:00.000Z',
      to: '2026-11-24T06:00:00.000Z',
    });
    // Clocks back in New York on 1 November: 01:00 comes twice, and every
    // hour after it is one further from midnight.
    const ny = (day: string, hour: number) =>
      slotInstants(day, day, hour, 'America/New_York');
    expect(ny('2026-11-01', 1)).toEqual({
      from: '2026-11-01T05:00:00.000Z',
      to: '2026-11-01T07:00:00.000Z',
    });
    expect(ny('2026-11-01', 9)).toEqual({
      from: '2026-11-01T14:00:00.000Z',
      to: '2026-11-01T15:00:00.000Z',
    });
    // … and forward on 8 March: there is no 02:00.
    expect(ny('2026-03-08', 9).from).toBe('2026-03-08T13:00:00.000Z');
    const none = ny('2026-03-08', 2);
    expect(none.from).toBe(none.to);
    // No midnight at all in Santiago on 6 September.
    expect(
      slotInstants('2026-09-06', '2026-09-06', null, 'America/Santiago').from
    ).toBe('2026-09-06T04:00:00.000Z');
    const gate = latestGate();
    const first = gate.start();
    const second = gate.start();
    expect([first(), second()]).toEqual([false, true]);
  });
});

describe('columns', () => {
  it('is 8–20, stretched to an hour with calls, or all 24', () => {
    expect(matrixView(M, D).columns.map((c) => c.hour)).toEqual([
      7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
    ]);
    expect(matrixView(M, { ...D, hours: 'all' }).columns).toHaveLength(24);
    expect(
      matrixView(M, D, { nowHour: 10 }).columns.map((c) => c.future)[4]
    ).toBe(true);
  });
  it('is days, or weeks past 31 days and when asked', () => {
    const days = Array.from(
      { length: 30 },
      (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`
    );
    const month = {
      ...M,
      range: {
        ...M.range,
        view: 'month' as const,
        bucket: 'day' as const,
        days,
      },
      cells: M.cells.map((c) => ({ ...c, h: null })),
    };
    expect(matrixView(month, D).columns).toHaveLength(30);
    // 1 November 2026 is a Sunday: W1 is that day alone.
    expect(
      matrixView(month, { ...D, by: 'week' }).columns.map((c) => c.days.length)
    ).toEqual([1, 7, 7, 7, 7, 1]);
    expect(dailyTrend(month, [0])[0]).toEqual({
      day: '2026-11-01',
      made: 22,
      inbound: 3,
      talkMinutes: 25,
    });
  });
  it('sums the week by day and by weekday and hour', () => {
    const week = {
      ...M,
      range: { ...M.range, view: 'week' as const, days: periodDaysList() },
    };
    const byDay = matrixView(week, D);
    expect(byDay.columns).toHaveLength(7);
    expect(byDay.total.cells[0].made).toBe(31);
    expect(matrixView(week, { ...D, by: 'hour' }).columns[0].kind).toBe('hour');
    expect(weekdayHourGrid(week, [0], [9, 10])[0].map((c) => c.made)).toEqual([
      12, 10,
    ]);
  });
});
const periodDaysList = () =>
  Array.from({ length: 7 }, (_, i) => `2026-11-${23 + i}`);

describe('rows', () => {
  it('groups people under their team with subtotals, No team last', () => {
    const v = matrixView(M, D);
    expect(v.groups.map((g) => g.team?.name ?? null)).toEqual([
      'Alpha',
      'Beta',
      null,
    ]);
    const alpha = v.groups[0].subtotal;
    expect([alpha.members, alpha.active, alpha.figures.made]).toEqual([
      2, 1, 22,
    ]);
    expect(alpha.figures.talkSeconds).toBe(1500);
    expect(alpha.cells[2].made).toBe(12);
    expect(perPerson(alpha, 'made')).toBe(11);
    expect(perDay(alpha, 'made')).toBe(22);
    expect(v.groups.flatMap((g) => g.rows)).toHaveLength(4);
    expect(v.total.figures.made).toBe(31);
    expect(v.unassigned?.figures.missed).toBe(2);
    expect(v.total.figures.missed).toBe(3);
  });
  it('counts those who left among the people while their calls show', () => {
    const [ahmed, ...rest] = M.people;
    const left = {
      ...M,
      people: [{ ...ahmed, left: true, teamId: null }, ...rest],
    };
    const v = matrixView(left, D);
    const none = v.groups.at(-1)!.subtotal;
    // Ahmed left (22 calls) and Dan, who never called.
    expect([none.members, none.active, perPerson(none, 'made')]).toEqual([
      2, 1, 11,
    ]);
    // Bilal left without a call in the period: nobody to count.
    const gone = matrixView(
      {
        ...M,
        people: M.people.map((p) =>
          p.name === 'Bilal' ? { ...p, left: true } : p
        ),
      },
      D
    );
    expect(gone.groups[0].subtotal.members).toBe(1);
  });
  it('an active day is a day with a call, not one still talked on', () => {
    const m = {
      ...M,
      range: {
        ...M.range,
        view: 'week' as const,
        days: ['2026-11-22', '2026-11-23'],
      },
      cells: [
        { ...M.cells[0], d: 0, h: 23 },
        {
          ...M.cells[0],
          d: 1,
          h: 0,
          made: 0,
          connected: 0,
          inbound: 0,
          answered: 0,
          missed: 0,
        },
      ],
    };
    const ahmed = matrixView(m, D).groups[0].rows.find(
      (r) => r.person!.name === 'Ahmed'
    )!;
    expect(ahmed.activeDays).toBe(1);
  });
  it('filters by team and search and hides people without calls', () => {
    expect(names(matrixView(M, { ...D, team: TEAM_B }))).toEqual(['Cara']);
    expect(names(matrixView(M, { ...D, team: 'none' }))).toEqual(['Dan']);
    expect(names(matrixView(M, { ...D, q: '102' }))).toEqual(['Bilal']);
    expect(matrixView(M, { ...D, q: 'ahm' }).unassigned).toBeNull();
    const v = matrixView(M, D, { hideEmpty: true });
    expect([names(v), v.hidden]).toEqual([['Ahmed', 'Cara'], 2]);
    const t = matrixView(M, { ...D, rows: 'teams', q: 'bilal' });
    expect(t.groups.map((g) => g.subtotal.figures.made)).toEqual([22]);
  });
  it('sorts by any column, nulls last, ties in order', () => {
    const v = matrixView(M, D);
    const rows = v.groups.flatMap((g) => g.rows);
    const by = (key: string, dir: 'asc' | 'desc') =>
      sortRows(rows, { key, dir }, 'made', v.columns).map(
        (r) => r.person!.name
      );
    expect(by('name', 'desc')).toEqual(['Dan', 'Cara', 'Bilal', 'Ahmed']);
    expect(by('rate', 'asc')).toEqual(['Cara', 'Ahmed', 'Bilal', 'Dan']);
    expect(by('rate', 'desc')).toEqual(['Ahmed', 'Cara', 'Bilal', 'Dan']);
    expect(by('h9', 'desc')[0]).toBe('Ahmed');
    expect(by('made', 'asc')).toEqual(['Bilal', 'Dan', 'Cara', 'Ahmed']);
  });
});

describe('heat', () => {
  it('tops out at the 95th percentile, not at one outlier', () => {
    const values = [...Array.from({ length: 19 }, () => 10), 1000];
    expect(heatTop(values)).toBe(10);
    expect(heatStep(10, heatTop(values))).toBe(6);
    expect(heatStep(1000, heatTop(values))).toBe(6);
    expect(heatStep(5, 10)).toBe(3);
    expect(heatStep(0, 10)).toBe(0);
    expect(heatTop([3, 0, 4])).toBe(4);
  });
});

describe('figures', () => {
  it('formats and compares', () => {
    expect([0, 20, 24 * 60, 3900].map(formatMinutes)).toEqual([
      '0m',
      '<1m',
      '24m',
      '1h 05m',
    ]);
    expect([changeRatio(15, 10), changeRatio(5, 0)]).toEqual([0.5, null]);
    const k = callKpis(matrixView(M, D));
    expect(k.made).toEqual({ value: 31, previous: 20 });
    expect(k.active).toEqual({ value: 2, previous: 1 });
    expect(k.average.value).toBe(75);
  });
  it('ranks people and finds who needs attention', () => {
    const b = callBoards(M, matrixView(M, D))!;
    expect(b.made.map((p) => p.name)).toEqual(['Ahmed', 'Cara']);
    // Dan has no extension.
    expect(b.attention.map((p) => p.name)).toEqual(['Bilal']);
    expect(callBoards({ ...M, scope: 'self' }, matrixView(M, D))).toBeNull();
    // First thing in the morning: one person's first calls are no measure.
    const few = (running: boolean) => {
      const m = {
        ...M,
        range: { ...M.range, running },
        people: M.people.map((p) => ({
          ...p,
          figures: {
            ...p.figures,
            made: p.name === 'Ahmed' ? 3 : 0,
            connected: 0,
            inbound: 0,
            talkSeconds: 0,
          },
        })),
      };
      return callBoards(m, matrixView(m, D))!.attention.map((p) => p.name);
    };
    expect(few(true)).toEqual([]);
    expect(few(false)).toEqual(['Bilal', 'Cara']);
  });
  it('exports what is on screen, neutralised', () => {
    const L = {
      name: 'Name',
      extension: 'Ext',
      team: 'Team',
      noTeam: 'No team',
      unnamed: '?',
      unassigned: 'Nobody',
      total: 'Total',
      calls: 'Calls made',
      talkMinutes: 'min',
      rate: 'Connected %',
      first: 'First',
      last: 'Last',
      members: 'Members',
      active: 'Active',
      metric: 'made',
      column: (c: { key: string }) => c.key,
      time: (s: string) => s,
    };
    const csv = matrixCsv(matrixView(M, D), D, L);
    expect(csv.header).toHaveLength(3 + 13 * 2 + 5);
    expect(csv.rows[0].slice(0, 3)).toEqual(['Ahmed', '101', 'Alpha']);
    expect(csv.rows.at(-1)![0]).toBe('Total');
    expect(csv.rows.every((r) => r.length === csv.header.length)).toBe(true);
    expect(buildCsv(csv.header, csv.rows)).toContain('"Ahmed"');
    expect(
      matrixCsv(
        matrixView(M, { ...D, rows: 'teams' }),
        { ...D, rows: 'teams' },
        L
      ).rows[0].slice(0, 3)
    ).toEqual(['Alpha', 2, 1]);
  });
});
