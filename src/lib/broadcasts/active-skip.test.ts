import { describe, expect, it } from 'vitest';

import {
  ACTIVE_SKIP_DEFAULT_DAYS,
  ACTIVE_SKIP_MAX_DAYS,
  ACTIVE_SKIP_PERIODS,
  BUSY_REASONS,
  activeSkipReason,
  normalizeSkipActiveDays,
  storedSkipActiveDays,
} from './active-skip';

describe('normalizeSkipActiveDays', () => {
  it('is on, at the default, when nothing was stored', () => {
    // A wizard state or a draft from before the rule existed.
    expect(normalizeSkipActiveDays(undefined)).toBe(ACTIVE_SKIP_DEFAULT_DAYS);
    expect(normalizeSkipActiveDays(null)).toBe(ACTIVE_SKIP_DEFAULT_DAYS);
  });

  it('is off only for a stored 0', () => {
    expect(normalizeSkipActiveDays(0)).toBe(0);
  });

  it('never reads a value it cannot use as "send to everyone"', () => {
    for (const bad of ['', '0', 'off', false, NaN, -1, Infinity, {}, []]) {
      expect(normalizeSkipActiveDays(bad)).toBe(ACTIVE_SKIP_DEFAULT_DAYS);
    }
  });

  it('keeps a period, whole and inside the range', () => {
    expect(normalizeSkipActiveDays(60)).toBe(60);
    expect(normalizeSkipActiveDays(60.9)).toBe(60);
    expect(normalizeSkipActiveDays(0.4)).toBe(1);
    expect(normalizeSkipActiveDays(9999)).toBe(ACTIVE_SKIP_MAX_DAYS);
  });

  it('offers the default among the wizard periods', () => {
    expect(ACTIVE_SKIP_PERIODS).toContain(ACTIVE_SKIP_DEFAULT_DAYS);
    for (const days of ACTIVE_SKIP_PERIODS) {
      expect(normalizeSkipActiveDays(days)).toBe(days);
    }
  });
});

describe('storedSkipActiveDays', () => {
  it('reads the period a campaign row carries', () => {
    expect(storedSkipActiveDays(90)).toBe(90);
    expect(storedSkipActiveDays(1)).toBe(1);
    expect(storedSkipActiveDays(ACTIVE_SKIP_MAX_DAYS)).toBe(
      ACTIVE_SKIP_MAX_DAYS
    );
  });

  it('is off for a campaign built without the rule: nothing defaults to on', () => {
    for (const off of [null, undefined, 0, -5, 366, 1.5, '90', NaN]) {
      expect(storedSkipActiveDays(off)).toBeNull();
    }
  });
});

describe('activeSkipReason', () => {
  it('names the reason on the recipient', () => {
    expect(activeSkipReason('open_case')).toBe(
      'Skipped: the customer has an open application'
    );
    expect(activeSkipReason('active_chat')).toBe(
      'Skipped: the customer has an active chat'
    );
  });

  it('has a reason for every answer the database gives', () => {
    for (const reason of BUSY_REASONS) {
      expect(activeSkipReason(reason)).toMatch(/^Skipped: /);
    }
  });

  it('still skips with a reason for an answer this build does not know', () => {
    expect(activeSkipReason('something_new')).toBe(
      'Skipped: the customer has an active chat or an open application'
    );
  });
});
