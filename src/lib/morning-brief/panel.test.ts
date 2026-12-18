import { describe, expect, it } from 'vitest';

import {
  briefEnabled,
  buildOutcome,
  clampIndex,
  loadedBrief,
  localDateTimeValue,
  moveTimeOk,
} from './panel';
import type { MorningBriefRow } from './types';

const ROW: MorningBriefRow = {
  id: 'b1',
  local_date: '2026-12-18',
  built_at: '2026-12-18T05:00:00Z',
  items: [],
  today: [],
  ai_used: false,
  item_states: {},
};

describe('briefEnabled', () => {
  it('shows the panel only on a 200 that says the brief is on', () => {
    expect(briefEnabled(200, { enabled: true })).toBe(true);
    expect(briefEnabled(200, { enabled: false })).toBe(false);
    expect(briefEnabled(200, { enabled: 'true' })).toBe(false);
    expect(briefEnabled(200, null)).toBe(false);
    expect(briefEnabled(200, {})).toBe(false);
  });

  it('hides it when the request fails', () => {
    expect(briefEnabled(401, { enabled: true })).toBe(false);
    expect(briefEnabled(500, { enabled: true })).toBe(false);
    expect(briefEnabled(0, null)).toBe(false);
  });
});

describe('buildOutcome', () => {
  it('reads 409 as the brief being off', () => {
    expect(buildOutcome(409)).toBe('off');
  });

  it('tells a refresh too often from another failure', () => {
    expect(buildOutcome(429)).toBe('too_often');
    expect(buildOutcome(500)).toBe('failed');
    expect(buildOutcome(403)).toBe('failed');
    expect(buildOutcome(200)).toBe('ok');
  });
});

describe('loadedBrief', () => {
  it('keeps the brief it found', () => {
    expect(loadedBrief(ROW)).toEqual({ row: ROW, state: 'ready' });
  });

  it('clears the brief in hand when it finds none or fails', () => {
    expect(loadedBrief(null)).toEqual({ row: null, state: 'none' });
    expect(loadedBrief('failed')).toEqual({ row: null, state: 'failed' });
  });
});

describe('clampIndex', () => {
  it('keeps a place inside the list', () => {
    expect(clampIndex(2, 5)).toBe(2);
  });

  it('never goes past the last item after the list shrank', () => {
    expect(clampIndex(6, 5)).toBe(4);
    expect(clampIndex(6, 1)).toBe(0);
  });

  it('never goes before the first, nor anywhere in an empty list', () => {
    expect(clampIndex(-1, 5)).toBe(0);
    expect(clampIndex(3, 0)).toBe(0);
  });
});

describe('moveTimeOk', () => {
  const now = new Date(2026, 11, 18, 10, 30, 15);

  it('takes a time after now', () => {
    expect(moveTimeOk('2026-12-19T09:00', now)).toBe(true);
    expect(moveTimeOk('2026-12-18T10:31', now)).toBe(true);
  });

  it('refuses a time before now, or nothing', () => {
    expect(moveTimeOk('2026-12-17T09:00', now)).toBe(false);
    expect(moveTimeOk('2026-12-18T10:30', now)).toBe(false);
    expect(moveTimeOk('', now)).toBe(false);
    expect(moveTimeOk('not a date', now)).toBe(false);
  });

  it('reads the field the way localDateTimeValue writes it', () => {
    expect(localDateTimeValue(now)).toBe('2026-12-18T10:30');
    const later = new Date(2026, 0, 5, 7, 4);
    expect(localDateTimeValue(later)).toBe('2026-01-05T07:04');
    expect(moveTimeOk(localDateTimeValue(later), now)).toBe(false);
  });
});
