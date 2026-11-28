import { describe, expect, it } from 'vitest';

import { EMPTY_FIGURES, type CallMatrixRange } from './call-matrix';
import { parseCallMatrix } from './call-matrix-parse';

const RANGE: CallMatrixRange = {
  view: 'week',
  from: '2026-11-22T20:00:00.000Z',
  to: '2026-11-24T20:00:00.000Z',
  timeZone: 'Asia/Dubai',
  days: ['2026-11-23', '2026-11-24'],
  bucket: 'hour',
  today: '2026-11-25',
  running: false,
  previousFrom: '2026-11-20T20:00:00.000Z',
  previousTo: '2026-11-22T20:00:00.000Z',
};
const BY_DAY: CallMatrixRange = { ...RANGE, view: 'month', bucket: 'day' };

const FIGURES = {
  made: 12,
  connected: 7,
  inbound: 5,
  answered: 4,
  missed: 1,
  talk_seconds: 1830,
  talk_calls: 11,
  longest_seconds: 600,
  unique_numbers: 9,
  first_at: '2026-11-23T05:01:02.123456+00:00',
  last_at: '2026-11-24T13:00:00+00:00',
};
const person = (id: string) => ({
  user_id: id,
  name: ` ${id} Name `,
  extension: '101',
  team_id: 't1',
  left: false,
  figures: FIGURES,
  previous: { made: 2 },
});
const answer = (over: Record<string, unknown> = {}) => ({
  scope: 'workspace',
  teams: [
    { id: 't1', name: 'North', leader_user_id: 'u9', leader_name: 'Lea' },
    { id: 't2', name: 'South', leader_user_id: null, leader_name: null },
  ],
  people: [person('u1'), person('u2'), person('u3')],
  unassigned: { figures: { missed: 3 }, previous: { missed: 4 } },
  cells: [
    [-1, 0, 8, 0, 0, 3, 0, 3, 0],
    [0, 0, 9, 4, 3, 2, 1, 1, 310],
    [2, 1, 23, 1, 0, 0, 0, 0, 0],
  ],
  ...over,
});
const parse = (over?: Record<string, unknown>, range = RANGE) =>
  parseCallMatrix(answer(over), range)!;

describe('parseCallMatrix', () => {
  it('reads the answer', () => {
    const m = parse();
    expect(m.scope).toBe('workspace');
    expect(m.range).toBe(RANGE);
    expect(m.teams).toEqual([
      { id: 't1', name: 'North', leaderUserId: 'u9', leaderName: 'Lea' },
      { id: 't2', name: 'South', leaderUserId: null, leaderName: null },
    ]);
    expect(m.people).toHaveLength(3);
    expect(m.people[0]).toEqual({
      userId: 'u1',
      name: 'u1 Name',
      extension: '101',
      teamId: 't1',
      left: false,
      figures: {
        made: 12,
        connected: 7,
        inbound: 5,
        answered: 4,
        missed: 1,
        talkSeconds: 1830,
        talkCalls: 11,
        longestSeconds: 600,
        uniqueNumbers: 9,
        firstAt: '2026-11-23T05:01:02.123Z',
        lastAt: '2026-11-24T13:00:00.000Z',
      },
      previous: { ...EMPTY_FIGURES, made: 2 },
    });
    expect(m.unassigned).toEqual({
      figures: { ...EMPTY_FIGURES, missed: 3 },
      previous: { ...EMPTY_FIGURES, missed: 4 },
    });
    expect(m.cells[1]).toEqual({
      p: 0,
      d: 0,
      h: 9,
      made: 4,
      connected: 3,
      inbound: 2,
      answered: 1,
      missed: 1,
      talkSeconds: 310,
    });
    expect(m.cells.map((c) => [c.p, c.d, c.h])).toEqual([
      [-1, 0, 8],
      [0, 0, 9],
      [2, 1, 23],
    ]);
  });

  it('files a leader of no team under the only team they lead', () => {
    const leader = (over: object) => ({
      ...person('u9'),
      team_id: null,
      ...over,
    });
    const of = (over: object, teams?: unknown[]) =>
      parse({ people: [leader(over)], ...(teams && { teams }) }).people[0]
        .teamId;
    expect(of({})).toBe('t1');
    // A member of another team stays there; one who left is nobody's.
    expect(of({ team_id: 't2' })).toBe('t2');
    expect(of({ left: true })).toBeNull();
    expect(of({ user_id: 'u8' })).toBeNull();
    // Of two teams there is no telling which.
    expect(
      of({}, [
        { id: 't1', name: 'North', leader_user_id: 'u9' },
        { id: 't2', name: 'South', leader_user_id: 'u9' },
        { id: 't3', name: 'West', leader_user_id: 'u9' },
      ])
    ).toBeNull();
  });
  it('is null when the answer is not an object', () => {
    for (const bad of [null, undefined, 'x', 7, true, [], [answer()]])
      expect(parseCallMatrix(bad, RANGE)).toBeNull();
  });

  it('is empty for an empty object', () => {
    expect(parseCallMatrix({}, RANGE)).toEqual({
      scope: 'self',
      range: RANGE,
      teams: [],
      people: [],
      unassigned: null,
      cells: [],
    });
    expect(
      parse({ teams: 'x', people: {}, cells: null, unassigned: [] })
    ).toMatchObject({ teams: [], people: [], cells: [], unassigned: null });
  });

  it('takes an unknown scope for the narrowest', () => {
    expect(parse({ scope: 'team' }).scope).toBe('team');
    for (const bad of ['everything', null, 3])
      expect(parse({ scope: bad }).scope).toBe('self');
  });

  it('gives the calls of nobody only to the workspace', () => {
    for (const scope of ['team', 'self', 'x'])
      expect(parse({ scope }).unassigned).toBeNull();
    expect(parse({ unassigned: null }).unassigned).toBeNull();
  });

  it('counts nothing that is not a number', () => {
    const bad = [-1, NaN, Infinity, 'abc', null, {}, true];
    for (const v of bad) {
      const [p] = parse({
        people: [{ ...person('u1'), figures: { made: v, talk_seconds: v } }],
      }).people;
      expect(p.figures).toEqual(EMPTY_FIGURES);
      const [c] = parse({ cells: [[0, 0, 0, v, v, v, v, v, v]] }).cells;
      expect(c).toMatchObject({ made: 0, missed: 0, talkSeconds: 0 });
    }
    // bigint and numeric arrive as text from some drivers.
    const [p] = parse({
      people: [{ ...person('u1'), figures: { made: '4', talk_seconds: 9.7 } }],
    }).people;
    expect(p.figures).toMatchObject({ made: 4, talkSeconds: 9 });
  });

  it('leaves unreadable times out', () => {
    for (const v of ['soon', '', null, 5, {}]) {
      const [p] = parse({
        people: [{ ...person('u1'), figures: { first_at: v, last_at: v } }],
      }).people;
      expect(p.figures).toMatchObject({ firstAt: null, lastAt: null });
    }
  });

  it('never shares a figures object', () => {
    const m = parse({
      people: [{ user_id: 'u1' }, { user_id: 'u2', figures: 'x' }],
    });
    expect(m.people[0]).toEqual({
      userId: 'u1',
      name: null,
      extension: null,
      teamId: null,
      left: false,
      figures: EMPTY_FIGURES,
      previous: EMPTY_FIGURES,
    });
    expect(m.people[0].figures).not.toBe(EMPTY_FIGURES);
    expect(m.people[0].figures).not.toBe(m.people[1].figures);
  });

  it('leaves out people and teams that are none', () => {
    const m = parse({
      people: [null, 'x', [], {}, { user_id: 5 }, { user_id: ' ' }],
      teams: [null, {}, { id: 3 }, { id: 't1' }],
      cells: [],
    });
    expect(m.people).toEqual([]);
    expect(m.teams).toEqual([
      { id: 't1', name: '', leaderUserId: null, leaderName: null },
    ]);
  });

  it('keeps every cell with its own person when one is left out', () => {
    const m = parse({
      people: [person('u1'), { name: 'no id' }, person('u3')],
      cells: [
        [-1, 0, 1, 1, 0, 0, 0, 0, 0],
        [0, 0, 1, 10, 0, 0, 0, 0, 0],
        [1, 0, 1, 20, 0, 0, 0, 0, 0],
        [2, 0, 1, 30, 0, 0, 0, 0, 0],
      ],
    });
    expect(m.people.map((p) => p.userId)).toEqual(['u1', 'u3']);
    expect(m.cells.map((c) => [m.people[c.p]?.userId ?? null, c.made])).toEqual(
      [
        [null, 1],
        ['u1', 10],
        ['u3', 30],
      ]
    );
  });

  it('drops the cells outside people, days and hours', () => {
    const rest = [1, 1, 1, 1, 1, 1];
    const m = parse({
      cells: [
        ...[-2, 3, 0.5, '0', null].map((p) => [p, 0, 0, ...rest]),
        ...[-1, 2, 0.5, '0', null].map((d) => [0, d, 0, ...rest]),
        ...[-1, 24, 0.5, '0', null].map((h) => [0, 0, h, ...rest]),
        null,
        {},
        [],
        'x',
        [2, 1, 23, ...rest],
      ],
    });
    expect(m.cells.map((c) => [c.p, c.d, c.h])).toEqual([[2, 1, 23]]);
  });

  it('has no hours when the bucket is a day', () => {
    const rest = [1, 1, 1, 1, 1, 1];
    const m = parse({ cells: [[0, 1, null, ...rest]] }, BY_DAY);
    expect(m.cells).toHaveLength(1);
    expect(m.cells[0]).toMatchObject({ p: 0, d: 1, h: null, made: 1 });
  });
});
