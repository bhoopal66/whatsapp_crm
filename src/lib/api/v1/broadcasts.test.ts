import { describe, expect, it } from 'vitest';

import {
  BROADCAST_COLUMNS,
  mayReadBroadcasts,
  parseBroadcastFilters,
} from './broadcasts';

const q = (s: string) => new URLSearchParams(s);

describe('parseBroadcastFilters', () => {
  it('reads nothing when nothing is given', () => {
    expect(parseBroadcastFilters(q(''))).toEqual({ ok: true, filters: {} });
  });

  it('reads the status and normalises since', () => {
    expect(
      parseBroadcastFilters(q('status=sent&since=2026-12-01T00:00:00%2B04:00'))
    ).toEqual({
      ok: true,
      filters: { status: 'sent', since: '2026-11-30T20:00:00.000Z' },
    });
  });

  it.each([
    [
      'status=done',
      "'status' must be one of draft, scheduled, sending, sent, failed, stopped",
    ],
    ['since=2026-12-01', "'since' must be an ISO 8601 time with a time zone"],
    ['since=x%2B0400', "'since' must be an ISO 8601 time with a time zone"],
    ['status=sent&status=failed', "'status' must be given once"],
  ])('refuses %s', (s, message) => {
    expect(parseBroadcastFilters(q(s))).toEqual({ ok: false, message });
  });
});

describe('mayReadBroadcasts', () => {
  it.each([
    [['broadcasts:read'], true],
    [['broadcasts:send'], true],
    [['messages:send', 'contacts:read'], false],
    [[], false],
  ])('%j → %s', (scopes, want) => {
    expect(mayReadBroadcasts(scopes)).toBe(want);
  });
});

it('never reads a recipient or a number', () => {
  expect(BROADCAST_COLUMNS).not.toMatch(/recipient_|phone|contact/);
});
