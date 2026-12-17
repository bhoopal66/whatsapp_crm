import { describe, expect, it } from 'vitest';

import { UNFUNDED_DEFAULTS, type UnfundedCustomer } from './unfunded';
import { daysSince, firstCustomerMessageDay } from './unfunded-view';

const TZ = 'Asia/Dubai';
const customer = (over: Partial<UnfundedCustomer> = {}): UnfundedCustomer => ({
  case_id: 'c1',
  ref: null,
  company: 'Sample Trading LLC',
  bank: 'Sample Bank',
  since: '2026-12-01T08:00:00Z',
  route: 'group',
  blocked: null,
  sent: 0,
  last: null,
  ...over,
});
const first = (customers: UnfundedCustomer[], at: string) =>
  firstCustomerMessageDay(UNFUNDED_DEFAULTS, customers, new Date(at), TZ);

describe('firstCustomerMessageDay', () => {
  // 2026-12-17 is a Thursday; the send time is 10:00 in Dubai (06:00 UTC).
  it('is today before the send time, else the next day', () => {
    expect(first([customer()], '2026-12-17T05:59:00Z')).toBe('2026-12-17');
    expect(first([customer()], '2026-12-17T06:00:00Z')).toBe('2026-12-18');
  });
  it('skips the days nothing is sent', () => {
    // After Saturday's send time: Sunday is not a send day.
    expect(first([customer()], '2026-12-19T08:00:00Z')).toBe('2026-12-21');
  });
  it('waits after the approval and after the last message', () => {
    const now = '2026-12-17T05:00:00Z';
    expect(first([customer({ since: '2026-12-15T22:00:00Z' })], now)).toBe(
      '2026-12-23'
    );
    const last = { date: '2026-12-15', reason: null };
    expect(first([customer({ last: { ...last, status: 'sent' } })], now)).toBe(
      '2026-12-22'
    );
    expect(first([customer({ last: { ...last, status: 'held' } })], now)).toBe(
      '2026-12-17'
    );
  });
  it('is the earliest customer, and null when none can be written to', () => {
    const now = '2026-12-17T05:00:00Z';
    const late = customer({ since: '2026-12-16T08:00:00Z' });
    expect(first([late, customer()], now)).toBe('2026-12-17');
    expect(first([customer({ blocked: 'loan' })], now)).toBeNull();
  });
});

it('counts the days since the approval on the workspace calendar', () => {
  // 22:00 UTC is already the next day in Dubai.
  expect(
    daysSince('2026-12-15T22:00:00Z', new Date('2026-12-17T05:00:00Z'), TZ)
  ).toBe(1);
});
