import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));

import { GET } from './route';

const NOW = new Date('2026-11-25T06:30:00Z'); // 10:30 in Dubai, a Wednesday
const USER = '6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const MATRIX = {
  scope: 'self',
  teams: [],
  people: [
    {
      user_id: USER,
      name: 'Sara',
      extension: '101',
      team_id: null,
      left: false,
      figures: { made: 3, first_at: '2026-11-25T05:00:00+00:00' },
      previous: { made: 1 },
    },
  ],
  unassigned: null,
  cells: [[0, 0, 9, 3, 2, 0, 0, 0, 95]],
};

type Result = {
  data: unknown;
  error: { message: string; code?: string } | null;
};
let zone: Result;
let matrix: Result;
let times: Result;
const TIMES = {
  scope: 'self',
  days: [
    [
      USER,
      '2026-11-25',
      '2026-11-25T05:00:00+00:00',
      '2026-11-25T06:10:00+00:00',
      '2026-11-25T06:14:00+00:00',
      4,
      1,
    ],
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  zone = { data: [{ timezone: 'Asia/Dubai' }], error: null };
  matrix = { data: MATRIX, error: null };
  times = { data: TIMES, error: null };
  mocks.rpc.mockImplementation(async (fn: string) =>
    fn === 'team_activity_limits'
      ? zone
      : fn === 'pbx_call_work_times'
        ? times
        : matrix
  );
  mocks.requireRole.mockResolvedValue({
    supabase: { rpc: mocks.rpc },
    accountId: 'acct-1',
    role: 'agent',
  });
});
afterEach(() => vi.useRealTimers());

const get = (query = '') =>
  GET(new Request(`http://x/api/pbx/calls/matrix${query}`));
const matrixArgs = () =>
  mocks.rpc.mock.calls.find(([fn]) => fn === 'pbx_call_matrix')?.[1];

describe('GET /api/pbx/calls/matrix', () => {
  it('is for viewers and up', async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error('forbidden'));
    const res = await get();
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(res.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("answers today in the account's zone by default, never stored", async () => {
    const res = await get('?tz=Asia/Seoul');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(mocks.rpc).toHaveBeenCalledWith('team_activity_limits', {
      p_account: 'acct-1',
    });
    expect(matrixArgs()).toEqual({
      p_from: '2026-11-24T20:00:00.000Z',
      p_to: '2026-11-25T20:00:00.000Z',
      p_tz: 'Asia/Dubai',
      p_bucket: 'hour',
      // Like with like: yesterday up to 10:30.
      p_prev_from: '2026-11-23T20:00:00.000Z',
      p_prev_to: '2026-11-24T06:30:00.000Z',
    });
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual([
      'cells',
      'people',
      'range',
      'scope',
      'teams',
      'unassigned',
      'workTimes',
      'workTimesError',
    ]);
    expect(body.scope).toBe('self');
    expect(body.unassigned).toBeNull();
    expect(body.range).toEqual({
      view: 'day',
      from: '2026-11-24T20:00:00.000Z',
      to: '2026-11-25T20:00:00.000Z',
      timeZone: 'Asia/Dubai',
      days: ['2026-11-25'],
      bucket: 'hour',
      today: '2026-11-25',
      running: true,
      previousFrom: '2026-11-23T20:00:00.000Z',
      previousTo: '2026-11-24T06:30:00.000Z',
    });
    expect(body.people[0]).toMatchObject({
      userId: USER,
      figures: { made: 3, firstAt: '2026-11-25T05:00:00.000Z', lastAt: null },
      previous: { made: 1 },
    });
    expect(body.cells).toEqual([
      {
        p: 0,
        d: 0,
        h: 9,
        made: 3,
        connected: 2,
        inbound: 0,
        answered: 0,
        missed: 0,
        talkSeconds: 95,
      },
    ]);
  });

  it('takes a week, a month and custom days, whole', async () => {
    for (const [query, bucket, from, to, days] of [
      [
        '?view=week&date=2026-11-10',
        'hour',
        '2026-11-08T20:00:00.000Z',
        '2026-11-15T20:00:00.000Z',
        7,
      ],
      [
        '?view=month',
        'day',
        '2026-10-31T20:00:00.000Z',
        '2026-11-30T20:00:00.000Z',
        30,
      ],
      [
        '?view=custom&from=2026-10-01&to=2026-10-03',
        'day',
        '2026-09-30T20:00:00.000Z',
        '2026-10-03T20:00:00.000Z',
        3,
      ],
    ] as const) {
      mocks.rpc.mockClear();
      const res = await get(query);
      expect(res.status).toBe(200);
      expect(matrixArgs()).toMatchObject({
        p_from: from,
        p_to: to,
        p_bucket: bucket,
      });
      expect((await res.json()).range.days).toHaveLength(days);
    }
  });

  it("falls back to the viewer's zone when none is saved or it cannot be read", async () => {
    zone = { data: [{ timezone: null }], error: null };
    await get('?tz=Asia/Seoul');
    // Midnight in Seoul (UTC+9).
    expect(matrixArgs()).toMatchObject({
      p_from: '2026-11-24T15:00:00.000Z',
      p_tz: 'Asia/Seoul',
    });

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.rpc.mockClear();
    zone = { data: null, error: { message: 'boom' } };
    const res = await get('?tz=Asia/Seoul');
    expect(res.status).toBe(200);
    expect((await res.json()).range.timeZone).toBe('Asia/Seoul');
    log.mockRestore();
  });

  it('refuses a bad view or period before asking', async () => {
    for (const [query, error] of [
      ['?view=year', 'Unknown view'],
      ['?view=', 'Unknown view'],
      ['?date=2026-02-30', 'A date must be a real day, as YYYY-MM-DD'],
      [
        '?view=custom&from=2026-10-01',
        'A custom period needs from and to dates (YYYY-MM-DD)',
      ],
      [
        '?view=custom&from=2026-10-03&to=2026-10-01',
        'The period ends before it starts',
      ],
      [
        '?view=custom&from=2026-01-01&to=2026-06-01',
        'A custom period spans at most 92 days',
      ],
    ]) {
      mocks.rpc.mockClear();
      const res = await get(query);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
      expect(matrixArgs()).toBeUndefined();
    }
  });

  it('answers what the database refuses, and hides its other errors', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [code, message, status, error] of [
      ['42501', 'Only members', 403, 'You cannot view these calls'],
      ['22023', 'Unknown time zone: X', 400, 'Unknown time zone: X'],
      [
        'PGRST202',
        'nope',
        503,
        'The call report needs database migration 340.',
      ],
      ['42883', 'nope', 503, 'The call report needs database migration 340.'],
      ['XX000', 'secret detail', 500, 'Failed to load the call report'],
    ] as const) {
      matrix = { data: null, error: { message, code } };
      const res = await get();
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
    }
    expect(log).toHaveBeenCalledWith(
      '[pbx] call matrix failed:',
      'secret detail'
    );

    for (const data of ['not an object', null, []]) {
      matrix = { data, error: null };
      expect((await get()).status).toBe(500);
    }
    log.mockRestore();
  });

  it('carries the first and last calls of the same period and zone', async () => {
    const res = await get('?view=week&date=2026-11-25');
    const body = await res.json();
    const asked = matrixArgs();
    expect(
      mocks.rpc.mock.calls.find(([fn]) => fn === 'pbx_call_work_times')?.[1]
    ).toEqual({ p_from: asked.p_from, p_to: asked.p_to, p_tz: 'Asia/Dubai' });
    expect(body.workTimesError).toBeNull();
    expect(body.workTimes).toEqual({
      scope: 'self',
      days: [
        {
          userId: USER,
          day: '2026-11-25',
          firstAt: '2026-11-25T05:00:00.000Z',
          lastAt: '2026-11-25T06:10:00.000Z',
          lastEnd: '2026-11-25T06:14:00.000Z',
          calls: 4,
          internal: 1,
        },
      ],
    });
  });

  it('still answers the report when the first and last calls cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Before migration 397: the section says so, nothing is logged.
    for (const code of ['PGRST202', '42883']) {
      times = { data: null, error: { message: 'no function', code } };
      const res = await get();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.people).toHaveLength(1);
      expect(body.workTimes).toBeNull();
      expect(body.workTimesError).toBe('migration');
    }
    expect(log).not.toHaveBeenCalled();

    times = { data: null, error: { message: 'secret detail', code: 'XX000' } };
    let body = await (await get()).json();
    expect(body.people).toHaveLength(1);
    expect([body.workTimes, body.workTimesError]).toEqual([null, 'failed']);
    expect(log).toHaveBeenCalledWith(
      '[pbx] call work times failed:',
      'secret detail'
    );

    times = { data: 'not an object', error: null };
    body = await (await get()).json();
    expect([body.workTimes, body.workTimesError]).toEqual([null, 'failed']);
    log.mockRestore();
  });
});
