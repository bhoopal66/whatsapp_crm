// List filters for conversations and contacts: each value is checked,
// times are normalised, and a bad value is refused rather than ignored.
import { describe, expect, it } from 'vitest';

import {
  parseContactFilters,
  parseConversationFilters,
  parseDealFilters,
  parseTaskFilters,
} from './list-filters';

const U = '33333333-3333-4333-8333-333333333333';
const q = (s: string) => new URLSearchParams(s);

describe('parseConversationFilters', () => {
  it('reads nothing when nothing is given', () => {
    expect(parseConversationFilters(q(''))).toEqual({ ok: true, filters: {} });
  });

  it('reads every filter, normalising the time', () => {
    expect(
      parseConversationFilters(
        q(
          `assigned_to=${U}&chat_tag_id=none&chat_sub_tag_id=${U}&last_message_since=2026-12-05T08:00:00%2B04:00&unread=true`
        )
      )
    ).toEqual({
      ok: true,
      filters: {
        assigned_to: U,
        chat_tag_id: 'none',
        chat_sub_tag_id: U,
        last_message_since: '2026-12-05T04:00:00.000Z',
        unread: true,
      },
    });
  });

  it('reads a status and a contact', () => {
    expect(
      parseConversationFilters(q(`status=pending&contact_id=${U}`))
    ).toEqual({ ok: true, filters: { status: 'pending', contact_id: U } });
  });

  it('takes none for unassigned', () => {
    expect(parseConversationFilters(q('assigned_to=none'))).toEqual({
      ok: true,
      filters: { assigned_to: 'none' },
    });
  });

  it.each([
    // A misspelt status used to answer an empty page, not an error.
    ['status=opne', "'status' must be one of open, pending, closed"],
    ['status=', "'status' must be one of open, pending, closed"],
    ['status=open&status=closed', "'status' must be given once"],
    ['contact_id=sara', "'contact_id' must be a uuid"],
    [`contact_id=${U}&contact_id=${U}`, "'contact_id' must be given once"],
    ['assigned_to=sara', "'assigned_to' must be a uuid or none"],
    ['chat_tag_id=Interested', "'chat_tag_id' must be a uuid or none"],
    ['chat_sub_tag_id=none', "'chat_sub_tag_id' must be a uuid"],
    [
      'last_message_since=2026-12-05',
      "'last_message_since' must be an ISO 8601 time with a time zone",
    ],
    ['unread=1', "'unread' must be true or false"],
  ])('refuses %s', (s, message) => {
    expect(parseConversationFilters(q(s))).toEqual({ ok: false, message });
  });
});

describe('parseContactFilters', () => {
  it('reads every filter', () => {
    expect(
      parseContactFilters(
        q(
          'opted_out=false&lead_source=web_form&created_since=2026-12-01T00:00:00Z'
        )
      )
    ).toEqual({
      ok: true,
      filters: {
        opted_out: false,
        lead_source: 'web_form',
        created_since: '2026-12-01T00:00:00.000Z',
      },
    });
  });

  it.each([
    ['opted_out=yes', "'opted_out' must be true or false"],
    [
      'lead_source=facebook',
      expect.stringContaining("'lead_source' must be one of ad, web_form"),
    ],
    [
      'created_since=yesterday',
      "'created_since' must be an ISO 8601 time with a time zone",
    ],
  ])('refuses %s', (s, message) => {
    expect(parseContactFilters(q(s))).toEqual({ ok: false, message });
  });
});

describe('time filters are strict ISO 8601', () => {
  const BAD = "'last_message_since' must be an ISO 8601 time with a time zone";
  it.each([
    // Date.parse reads this as the year 0400: an unfiltered list.
    'x%2B0400',
    // Month-first in Date.parse: 5 December, not 12 May.
    '12/05/2026 10:00 %2B0400',
    // Would roll over to 2 March.
    '2026-02-30T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-12-05T24:00:00Z',
    '2026-12-05T10:60:00Z',
    // Parse here, fail in Postgres.
    '0000-01-01T00:00:00Z',
    '-000001-01-01T00:00:00Z',
    '%2B275760-01-01T00:00:00Z',
    '2026-12-05T10:00:00%2B15:00',
    // No zone, or a literal + that arrived as a space.
    '2026-12-05T10:00:00',
    '2026-12-05T10:00:00+04:00',
    '',
  ])('refuses %s', (v) => {
    expect(parseConversationFilters(q(`last_message_since=${v}`))).toEqual({
      ok: false,
      message: BAD,
    });
  });

  it.each([
    ['2026-12-05T08:00:00Z', '2026-12-05T08:00:00.000Z'],
    ['2026-12-05T08:00Z', '2026-12-05T08:00:00.000Z'],
    ['2026-12-05T08:00:00.123456%2B04:00', '2026-12-05T04:00:00.123Z'],
    ['2026-12-05T08:00:00-0330', '2026-12-05T11:30:00.000Z'],
    ['2024-02-29T00:00:00Z', '2024-02-29T00:00:00.000Z'],
  ])('reads %s', (v, iso) => {
    expect(parseContactFilters(q(`created_since=${v}`))).toEqual({
      ok: true,
      filters: { created_since: iso },
    });
  });
});

describe('a filter given twice is refused, not first-wins', () => {
  it.each([
    'unread=true&unread=false',
    `assigned_to=none&assigned_to=${U}`,
    `chat_tag_id=${U}&chat_tag_id=none`,
    `chat_sub_tag_id=${U}&chat_sub_tag_id=${U}`,
    'last_message_since=2026-12-05T08:00:00Z&last_message_since=2026-12-01T08:00:00Z',
  ])('conversations: %s', (s) => {
    const key = s.split('=')[0];
    expect(parseConversationFilters(q(s))).toEqual({
      ok: false,
      message: `'${key}' must be given once`,
    });
  });

  it.each([
    'opted_out=true&opted_out=false',
    'lead_source=ad&lead_source=web_form',
    'created_since=2026-12-05T08:00:00Z&created_since=2026-12-01T08:00:00Z',
  ])('contacts: %s', (s) => {
    const key = s.split('=')[0];
    expect(parseContactFilters(q(s))).toEqual({
      ok: false,
      message: `'${key}' must be given once`,
    });
  });
});

describe('parseDealFilters', () => {
  it('reads the close-date range and updated_since', () => {
    expect(
      parseDealFilters(
        q(
          'close_from=2026-12-01&close_to=2026-12-15&updated_since=2026-12-04T00:00:00%2B04:00'
        )
      )
    ).toEqual({
      ok: true,
      filters: {
        close_from: '2026-12-01',
        close_to: '2026-12-15',
        updated_since: '2026-12-03T20:00:00.000Z',
      },
    });
  });

  it.each([
    ['close_from=2026-02-30', "'close_from' must be a date (YYYY-MM-DD)"],
    ['close_to=15/12/2026', "'close_to' must be a date (YYYY-MM-DD)"],
    ['close_to=2026-12-15T00:00:00Z', "'close_to' must be a date (YYYY-MM-DD)"],
    [
      'close_from=2026-12-15&close_to=2026-12-01',
      "'close_from' must not be after 'close_to'",
    ],
    [
      'updated_since=x+0400',
      "'updated_since' must be an ISO 8601 time with a time zone",
    ],
    [
      'stage_entered_before=2026-12-01',
      "'stage_entered_before' must be an ISO 8601 time with a time zone",
    ],
    [
      'closed_since=x+0400',
      "'closed_since' must be an ISO 8601 time with a time zone",
    ],
    [
      'close_from=2026-12-01&close_from=2026-12-02',
      "'close_from' must be given once",
    ],
  ])('refuses %s', (s, message) => {
    expect(parseDealFilters(q(s))).toEqual({ ok: false, message });
  });
});

describe('parseTaskFilters', () => {
  it('reads due_before and due_after', () => {
    expect(
      parseTaskFilters(
        q('due_after=2026-12-05T00:00:00Z&due_before=2026-12-06T00:00:00Z')
      )
    ).toEqual({
      ok: true,
      filters: {
        due_after: '2026-12-05T00:00:00.000Z',
        due_before: '2026-12-06T00:00:00.000Z',
      },
    });
  });

  it.each([
    [
      'due_before=tomorrow',
      "'due_before' must be an ISO 8601 time with a time zone",
    ],
    [
      'due_after=2026-12-06T00:00:00Z&due_before=2026-12-05T00:00:00Z',
      "'due_after' must be before 'due_before'",
    ],
  ])('refuses %s', (s, message) => {
    expect(parseTaskFilters(q(s))).toEqual({ ok: false, message });
  });
});
