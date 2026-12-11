import { describe, expect, it } from 'vitest';

import {
  activeStaffMembers,
  lastRunSummary,
  numberCoverage,
  previewGroups,
  safeTimeZone,
  sendReason,
  sortSendsNewestFirst,
  weekdayLabel,
  zonedDate,
  zonedTime,
} from './view';

describe('zoned date and time', () => {
  it('reads an instant on the workspace clock', () => {
    const at = new Date('2026-12-10T21:30:00Z');
    expect(zonedDate(at, 'Asia/Dubai')).toBe('2026-12-11');
    expect(zonedTime(at, 'Asia/Dubai')).toBe('01:30');
    expect(zonedDate(at, 'UTC')).toBe('2026-12-10');
  });
  it('falls back to the default zone for an unknown one', () => {
    expect(safeTimeZone('Not/AZone')).toBe('Asia/Dubai');
    expect(safeTimeZone(null)).toBe('Asia/Dubai');
    expect(safeTimeZone('Europe/London')).toBe('Europe/London');
  });
});

describe('lastRunSummary', () => {
  const now = new Date('2026-12-11T08:00:00Z'); // 12:00 in Dubai
  it('says not run yet without a run', () => {
    expect(lastRunSummary(undefined, now, 'Asia/Dubai')).toEqual({
      key: 'never',
    });
  });
  it('says today for a run on the same local day', () => {
    expect(
      lastRunSummary(
        { ran_at: '2026-12-11T06:31:00Z', matched: 4 },
        now,
        'Asia/Dubai'
      )
    ).toEqual({ key: 'today', time: '10:31', count: 4 });
  });
  it('gives the date for an earlier local day, even when UTC agrees', () => {
    // 21:00 UTC on the 10th is already the 11th in Dubai, but the 10th
    // in UTC: the workspace clock decides.
    const run = { ran_at: '2026-12-10T19:00:00Z', matched: 0 };
    expect(lastRunSummary(run, now, 'Asia/Dubai')).toEqual({
      key: 'onDate',
      at: run.ran_at,
      time: '23:00',
      count: 0,
    });
    expect(
      lastRunSummary(
        { ran_at: '2026-12-10T21:00:00Z', matched: 1 },
        now,
        'Asia/Dubai'
      ).key
    ).toBe('today');
  });
});

describe('the log', () => {
  it('sorts newest first', () => {
    const sends = [
      { id: 'a', created_at: '2026-12-10T06:00:00Z' },
      { id: 'b', created_at: '2026-12-11T06:00:00Z' },
      { id: 'c', created_at: '2026-12-11T06:00:00Z' },
    ];
    expect(sortSendsNewestFirst(sends).map((s) => s.id)).toEqual([
      'c',
      'b',
      'a',
    ]);
  });
  it('gives a reason only for failed and skipped sends', () => {
    expect(sendReason({ status: 'sent', error: null })).toBeNull();
    expect(sendReason({ status: 'queued', error: 'rule_off' })).toBeNull();
    expect(
      sendReason({ status: 'failed', error: 'gateway_refused: blocked' })
    ).toEqual({ key: 'gateway_refused', detail: 'blocked' });
    expect(sendReason({ status: 'skipped', error: 'no_number' })).toEqual({
      key: 'no_number',
      detail: null,
    });
  });
});

describe('previewGroups', () => {
  it('splits people into the three groups, each by name', () => {
    const p = (full_name: string, matched: boolean, has_number: boolean) => ({
      full_name,
      matched,
      has_number,
    });
    const g = previewGroups([
      p('Zed', true, true),
      p('Amal', true, true),
      p('Bo', true, false),
      p('Cy', false, true),
      p('Di', false, false),
    ]);
    expect(g.send.map((x) => x.full_name)).toEqual(['Amal', 'Zed']);
    expect(g.noNumber.map((x) => x.full_name)).toEqual(['Bo']);
    expect(g.notMatched.map((x) => x.full_name)).toEqual(['Cy', 'Di']);
  });
});

describe('members', () => {
  const m = (
    user_id: string,
    role: string,
    whatsapp_number: string | null,
    deactivated_at: string | null = null
  ) => ({ user_id, role, whatsapp_number, deactivated_at });
  const members = [
    m('1', 'agent', '+971500000001'),
    m('2', 'owner', null),
    m('3', 'bank_guest', '+971500000003'),
    m('4', 'agent', '+971500000004', '2026-12-01T00:00:00Z'),
    m('5', 'team_leader', '  '),
  ];
  it('keeps active staff only', () => {
    expect(activeStaffMembers(members).map((x) => x.user_id)).toEqual([
      '1',
      '2',
      '5',
    ]);
  });
  it('counts who has a number among them', () => {
    expect(numberCoverage(members)).toEqual({ withNumber: 1, total: 3 });
  });
});

describe('weekdayLabel', () => {
  it('names ISO weekdays', () => {
    expect(weekdayLabel(1, 'en')).toBe('Mon');
    expect(weekdayLabel(6, 'en')).toBe('Sat');
    expect(weekdayLabel(7, 'en')).toBe('Sun');
  });
});
