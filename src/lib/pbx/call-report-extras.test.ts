import { describe, expect, it, vi } from 'vitest';

import { CALL_MATRIX_FIXTURE as M, TEAM_A } from './call-matrix.fixture';
import { callBoards, matrixView } from './call-matrix-view';
import {
  boardRows,
  hourBars,
  readSlotCalls,
  slotHours,
  slotLoader,
  slotQuery,
  statsHourBars,
  teamBars,
  trendPoints,
  type CallPage,
  type SlotCall,
  type SlotList,
} from './call-report-extras';

const TZ = 'Asia/Dubai';
const call = (id: string, startedAt: string) =>
  ({ id, startedAt, userId: 'u1' }) as SlotCall;
const slot = (over = {}) => ({
  userIds: ['u1'],
  from: '2026-11-22T20:00:00.000Z',
  to: '2026-11-29T20:00:00.000Z',
  self: false,
  ...over,
});
const view = matrixView(M, {
  by: 'day',
  hours: 'work',
  team: null,
  q: '',
  metric: 'made',
  rows: 'teams',
  sort: null,
});

describe('slotQuery', () => {
  it('asks for one person, several, or my own', () => {
    expect(slotQuery(slot())).toContain('scope=all&userId=u1');
    expect(slotQuery(slot({ userIds: ['a', 'b'] }))).toContain('userIds=a%2Cb');
    expect(slotQuery(slot({ self: true }))).toContain('scope=mine&userId=u1');
    expect(slotQuery(slot({ userIds: [] }))).toBeNull();
  });
  it('goes on from the cursor, and leaves out more ids than a URL holds', () => {
    const many = Array.from({ length: 150 }, (_, i) => `p${i}`);
    const q = slotQuery(slot({ userIds: many }), {
      startedAt: '2026-11-23T06:00:00.123456+00:00',
      id: 'x',
    })!;
    expect(q).not.toContain('userId');
    expect(new URLSearchParams(q).get('before')).toBe(
      '2026-11-23T06:00:00.123456+00:00'
    );
    expect(q).toContain('beforeId=x');
  });
});

describe('readSlotCalls', () => {
  const page = (n: number, hour: string, truncated = true): CallPage => ({
    calls: Array.from({ length: n }, (_, i) =>
      call(`${hour}-${i}-${Math.random()}`, `2026-11-23T${hour}:00:00Z`)
    ),
    truncated,
  });
  it('reads one page of a plain slot, and knows where to go on', async () => {
    const fetchPage = vi.fn(async () => page(100, '06'));
    const got = await readSlotCalls(slot(), null, fetchPage, () => true);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(got).toMatchObject({ cut: false });
    expect(got?.next).toMatchObject({
      window: 0,
      after: { id: got?.calls.at(-1)?.id },
    });
  });
  it('asks for an hour of several days day by day, newest first', async () => {
    const windows = ['21', '22', '23'].map((d) => ({
      from: `2026-11-${d}T06:00:00.000Z`,
      to: `2026-11-${d}T07:00:00.000Z`,
    }));
    const asked: string[] = [];
    const s = slot({ windows, hours: [10] });
    const days = (full: string | null) => async (query: string) => {
      const q = new URLSearchParams(query);
      const day = q.get('from')!.slice(8, 10);
      asked.push(day + (q.get('before') ? '+' : ''));
      return {
        calls: [
          call(`${day}${q.get('before') ?? ''}`, `2026-11-${day}T06:05:00Z`),
        ],
        truncated: day === full && !q.get('before'),
      };
    };
    const got = await readSlotCalls(s, null, days(null), () => true);
    expect(asked).toEqual(['23', '22', '21']);
    expect(got?.calls.map((c) => c.id)).toEqual(['23', '22', '21']);
    expect(got).toMatchObject({ next: null, cut: false });

    // A day with more than a page: what follows it comes with "Load more".
    asked.length = 0;
    const part = await readSlotCalls(s, null, days('22'), () => true);
    expect(part?.calls.map((c) => c.id)).toEqual(['23', '22']);
    expect(part?.next).toMatchObject({ window: 1, after: { id: '22' } });
    asked.length = 0;
    const rest = await readSlotCalls(s, part!.next, days('22'), () => true);
    expect(asked).toEqual(['22+', '21']);
    expect(rest).toMatchObject({ next: null, cut: false });
    expect(rest?.calls).toHaveLength(2);
  });
  const crowd = Array.from({ length: 150 }, (_, i) => `p${i}`);
  it('stops after ten pages of other people\u2019s calls and says so', async () => {
    const fetchPage = vi.fn(async () => {
      if (fetchPage.mock.calls.length > 15) throw new Error('never stops');
      return page(200, '09');
    });
    const got = await readSlotCalls(
      slot({ userIds: crowd }),
      null,
      fetchPage,
      () => true
    );
    expect(fetchPage).toHaveBeenCalledTimes(10);
    expect(got).toMatchObject({ calls: [], cut: true });
    expect(got?.next).not.toBeNull();
  });
  it('ends with the last page, and asks nothing about nobody', async () => {
    const got = await readSlotCalls(
      slot(),
      null,
      async () => page(3, '06', false),
      () => true
    );
    expect(got).toMatchObject({ next: null, cut: false });
    const fetchPage = vi.fn();
    expect(
      await readSlotCalls(slot({ userIds: [] }), null, fetchPage, () => true)
    ).toEqual({ calls: [], next: null, cut: false });
    expect(
      await readSlotCalls(slot({ windows: [] }), null, fetchPage, () => true)
    ).toEqual({ calls: [], next: null, cut: false });
    expect(fetchPage).not.toHaveBeenCalled();
  });
});

describe('slotLoader', () => {
  it('ignores a late answer for another slot, and one after closing', async () => {
    const answers: ((p: CallPage) => void)[] = [];
    let shown: SlotList | null = null;
    const loader = slotLoader(
      () => new Promise((r) => answers.push(r)),
      (l) => (shown = l)
    );
    const at = '2026-11-23T06:00:00Z';
    const first = loader.load(slot());
    const second = loader.load(slot({ userIds: ['u2'] }));
    answers[1]({ calls: [call('new', at)], truncated: false });
    await second;
    answers[0]({ calls: [call('old', at)], truncated: false });
    await first;
    expect(shown!.calls.map((c) => c.id)).toEqual(['new']);

    const third = loader.load(slot());
    loader.close();
    answers[2]({ calls: [call('closed', at)], truncated: false });
    await third;
    expect(shown!.calls).toEqual([]);
  });
  it('keeps what it has when the next page fails', async () => {
    const lists: SlotList[] = [];
    const loader = slotLoader(
      async () => {
        throw new Error('500');
      },
      (l) => lists.push(l)
    );
    const had = {
      calls: [call('a', '2026-11-23T06:00:00Z')],
      next: { window: 0, after: { startedAt: 'x', id: 'a' } },
      cut: false,
    };
    await loader.load(slot(), had);
    expect(lists.at(-1)).toEqual({ ...had, status: 'failed' });
  });
});

describe('the figures', () => {
  it('sums the hours of the people asked for', () => {
    const bars = hourBars(M, [M.people[0].userId])!;
    expect(bars).toHaveLength(24);
    expect(bars[9]).toEqual({ hour: 9, calls: 15, talkSeconds: 1450 });
    expect(hourBars({ ...M, range: { ...M.range, bucket: 'day' } }, [])).toBe(
      null
    );
    const c = { hour: 9, calls: 2, talkSeconds: 5 };
    expect(statsHourBars([c, c])[9]).toMatchObject({ calls: 4 });
  });
  it('knows the hours of a slot', () => {
    expect(slotHours(slot(), TZ)).toEqual([]);
    expect(slotHours(slot({ hours: [10] }), TZ)).toEqual([10]);
    expect(slotHours(slot({ to: '2026-11-22T21:00:00.000Z' }), TZ)).toEqual([
      0,
    ]);
  });
  it('ranks the boards and gives a reason', () => {
    const b = boardRows(callBoards(M, view)!, M);
    expect(b.made.map((r) => [r.person.name, r.value, r.team])).toEqual([
      ['Ahmed', 22, 'Alpha'],
      ['Cara', 9, 'Beta'],
    ]);
    expect(b.made[1].share).toBeCloseTo(9 / 22);
    expect(b.attention.map((r) => [r.person.name, r.reason])).toEqual([
      ['Bilal', 'none'],
    ]);
  });
  it('draws hours for one day and days for more', () => {
    const points = trendPoints(M, [0, 2], [9, 10]);
    expect(points[0]).toEqual({
      key: '09:00',
      made: 20,
      answered: 2,
      missed: 1,
      talkMinutes: 29,
    });
    const days = trendPoints(
      { ...M, range: { ...M.range, bucket: 'day' } },
      [0],
      []
    );
    expect(days).toMatchObject([{ key: '2026-11-23', made: 22 }]);
  });
  it('compares the teams, the biggest first', () => {
    const bars = teamBars(
      view.groups.map((g) => g.subtotal),
      'made'
    );
    expect(bars[0]).toEqual({
      id: TEAM_A,
      name: 'Alpha',
      total: 22,
      perPerson: 11,
      members: 2,
      active: 1,
      share: 1,
    });
    expect(bars.map((b) => b.id).at(-1)).toBe('none');
  });
});
