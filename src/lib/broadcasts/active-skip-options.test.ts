import { describe, expect, it } from 'vitest';
import {
  activeSkipAfterToggle,
  activeSkipOptions,
} from '@/lib/broadcasts/active-skip-options';
import { ACTIVE_SKIP_DEFAULT_DAYS } from '@/lib/broadcasts/active-skip';

describe('activeSkipOptions', () => {
  it('offers 1, 2, 3 and 6 months', () => {
    expect(activeSkipOptions(90)).toEqual([
      { days: 30, months: 1 },
      { days: 60, months: 2 },
      { days: 90, months: 3 },
      { days: 180, months: 6 },
    ]);
  });

  it('keeps a period off the list, in order, as days', () => {
    expect(activeSkipOptions(45)).toEqual([
      { days: 30, months: 1 },
      { days: 45, months: null },
      { days: 60, months: 2 },
      { days: 90, months: 3 },
      { days: 180, months: 6 },
    ]);
    expect(activeSkipOptions(365).at(-1)).toEqual({ days: 365, months: null });
  });

  it('adds nothing for the switched-off value', () => {
    expect(activeSkipOptions(0)).toHaveLength(4);
  });
});

describe('activeSkipAfterToggle', () => {
  it('writes 0 when unticked, never undefined', () => {
    expect(activeSkipAfterToggle(false, 60)).toBe(0);
  });

  it('writes the period chosen last when ticked', () => {
    expect(activeSkipAfterToggle(true, 180)).toBe(180);
    expect(activeSkipAfterToggle(true, 45)).toBe(45);
  });

  it('falls back to the default when no period was chosen', () => {
    expect(activeSkipAfterToggle(true, 0)).toBe(ACTIVE_SKIP_DEFAULT_DAYS);
  });
});
