import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CallMatrix } from '@/lib/pbx/call-matrix';
import {
  CALL_MATRIX_FIXTURE as M,
  TEAM_A,
  TEAM_B,
} from '@/lib/pbx/call-matrix.fixture';
import {
  analysisSearch,
  readCallReportParams,
} from '@/lib/pbx/call-matrix-params';
import {
  customProblem,
  effectiveParams,
  hourIn,
  mergeReportSearch,
  pickedDate,
  reportControls,
  showsTeams,
  writeReportParams,
} from './report-url';

const read = (qs: string) => {
  const q = new URLSearchParams(qs);
  return readCallReportParams((k) => q.get(k));
};
/** Leads Alpha only, and is in no team. */
const LEADER: CallMatrix = {
  ...M,
  scope: 'team',
  teams: [M.teams[0]],
  unassigned: null,
};
const SELF: CallMatrix = {
  ...M,
  scope: 'self',
  teams: [],
  people: [M.people[0]],
  unassigned: null,
};

afterEach(() => vi.unstubAllGlobals());

/** A page whose replaceState is seen by location at once, as a browser's. */
function page(search: string) {
  const location = { pathname: '/calls/report', search };
  vi.stubGlobal('window', {
    location,
    history: {
      replaceState: (_: unknown, __: string, url: string) => {
        const at = url.indexOf('?');
        location.search = at < 0 ? '' : url.slice(at);
      },
    },
  });
  return location;
}

describe('writeReportParams', () => {
  it('keeps both of two changes made before the screen renders again', () => {
    const location = page('?tab=week');
    writeReportParams({ metric: 'talk' });
    writeReportParams({ hours: 'all' });
    expect(location.search).toBe('?tab=week&metric=talk&hours=all');
  });

  it('leaves no question mark behind', () => {
    const location = page('?q=ahmed');
    writeReportParams({ q: '' });
    expect(location.search).toBe('');
  });
});

describe('mergeReportSearch', () => {
  it('keeps what the other tabs were on', () => {
    // Custom's days, and Analysis' own, wait in the URL.
    const week = mergeReportSearch(
      'tab=custom&from=2026-11-01&to=2026-11-10&metric=talk',
      { tab: 'week' }
    );
    expect(week).toBe('tab=week&metric=talk&from=2026-11-01&to=2026-11-10');
    expect(mergeReportSearch(week, { tab: 'custom' })).toBe(
      'tab=custom&from=2026-11-01&to=2026-11-10&metric=talk'
    );
    const analysis = analysisSearch(week, 'period=month&user=all');
    expect(analysis).toContain('tab=analysis');
    const day = mergeReportSearch(analysis, { tab: 'day' });
    expect(Object.fromEntries(new URLSearchParams(day))).toEqual({
      tab: 'day',
      metric: 'talk',
      from: '2026-11-01',
      to: '2026-11-10',
      period: 'month',
      user: 'all',
    });
    // … and today is today: what a change empties does not come back.
    expect(mergeReportSearch('tab=week&date=2026-11-03', { date: null })).toBe(
      'tab=week'
    );
    expect(
      mergeReportSearch('tab=custom&from=2026-11-01&to=2026-11-10', {
        from: '2026-11-02',
        to: '2026-11-03',
      })
    ).toBe('tab=custom&from=2026-11-02&to=2026-11-03');
  });
  it('Analysis leaves the other tabs alone', () => {
    expect(
      analysisSearch('tab=analysis&period=month&user=all&date=2026-11-03', '')
    ).toBe('tab=analysis&date=2026-11-03');
    expect(
      analysisSearch(
        'metric=talk',
        'period=custom&from=2026-11-01&to=2026-11-02'
      )
    ).toBe(
      'metric=talk&tab=analysis&period=custom&from=2026-11-01&to=2026-11-02'
    );
  });
  it('starts a tab with days as columns and no column sort', () => {
    expect(
      mergeReportSearch('tab=week&by=hour&sort=-h9', { tab: 'month' })
    ).toBe('tab=month');
    expect(mergeReportSearch('tab=week&sort=-rate', { tab: 'month' })).toBe(
      'tab=month&sort=-rate'
    );
  });

  it('drops a column sort with the period and the columns it was of', () => {
    expect(mergeReportSearch('sort=-h9', { date: '2026-11-20' })).toBe(
      'date=2026-11-20'
    );
    expect(mergeReportSearch('tab=week&sort=-h9', { by: 'hour' })).toBe(
      'tab=week&by=hour'
    );
    expect(mergeReportSearch('sort=-h9', { metric: 'talk' })).toBe(
      'metric=talk&sort=-h9'
    );
  });

  it('leaves the Analysis tab for the tab picked, also from an old link', () => {
    const old = 'period=week&user=everyone';
    expect(read(old).tab).toBe('analysis');
    const day = mergeReportSearch(old, { tab: 'day' });
    expect(read(day).tab).toBe('day');
    expect(mergeReportSearch(day, { tab: 'analysis' })).toContain(
      'period=week&user=everyone'
    );
  });
});

describe('effectiveParams', () => {
  it('shows an admin teams; an unknown one is everyone', () => {
    expect(effectiveParams(read(`rows=teams&team=${TEAM_A}`), M)).toMatchObject(
      { rows: 'teams', team: TEAM_A }
    );
    const other = '00000000-0000-4000-8000-0000000000ff';
    expect(effectiveParams(read(`team=${other}`), M).team).toBeNull();
    expect(effectiveParams(read('team=none'), M).team).toBe('none');
  });

  it('gives a leader of one team no Teams rows', () => {
    const p = effectiveParams(read(`rows=teams&team=${TEAM_B}&q=ah`), LEADER);
    expect(p).toMatchObject({ rows: 'people', team: null, q: 'ah' });
    expect(reportControls({ ...LEADER, teams: M.teams }).rows).toBe(true);
  });

  it('never filters one’s own report by what cannot be cleared', () => {
    const p = effectiveParams(read('rows=teams&team=none&q=zzz'), SELF);
    expect(p).toMatchObject({ rows: 'people', team: null, q: '' });
    expect(reportControls(SELF).people).toBe(false);
  });

  it('has no team select with one choice', () => {
    const one = { ...LEADER, people: [M.people[0]] };
    expect(showsTeams(reportControls(one))).toBe(false);
    expect(effectiveParams(read(`team=${TEAM_A}`), one).team).toBeNull();
    expect(showsTeams(reportControls(LEADER))).toBe(true);
  });

  it('takes only columns the tab has', () => {
    const by = (qs: string) => effectiveParams(read(qs), null).by;
    expect(by('tab=week&by=hour')).toBe('hour');
    expect(by('tab=week&by=week')).toBe('day');
    expect(by('tab=month&by=week')).toBe('week');
    expect(by('tab=month&by=hour')).toBe('day');
  });
});

describe('pickedDate', () => {
  const today = '2026-11-25';
  it('stores null for the period holding today', () => {
    expect(pickedDate('day', today, today)).toBeNull();
    expect(pickedDate('week', '2026-11-23', today)).toBeNull();
    expect(pickedDate('month', '2026-11-01', today)).toBeNull();
    expect(pickedDate('day', '2026-11-24', today)).toBe('2026-11-24');
  });
  it('stores nothing while a year is typed, or for days to come', () => {
    for (const v of ['', '0002-11-24', '0202-11-24', '2026-02-30'])
      expect(pickedDate('day', v, today)).toBeUndefined();
    expect(pickedDate('day', '2026-11-26', today)).toBeUndefined();
    expect(pickedDate('week', '2026-12-01', today)).toBeUndefined();
  });
});

it('customProblem', () => {
  expect(customProblem('0202-01-01', '0202-01-02')).toBe('missing');
  expect(customProblem('2026-11-02', '2026-11-01')).toBe('order');
  expect(customProblem('2026-01-01', '2026-11-01')).toBe('span');
  expect(customProblem('2026-11-01', '2026-11-02')).toBeNull();
});

it('hourIn is the zone’s hour, 0 at midnight', () => {
  expect(hourIn(Date.parse('2026-11-23T06:30:00Z'), 'Asia/Dubai')).toBe(10);
  expect(hourIn(Date.parse('2026-11-23T20:00:00Z'), 'Asia/Dubai')).toBe(0);
});
