// List filters for conversations and contacts: each value is checked,
// times are normalised, and a bad value is refused rather than ignored.
import { describe, expect, it } from 'vitest';

import { parseContactFilters, parseConversationFilters } from './list-filters';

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

  it('takes none for unassigned', () => {
    expect(parseConversationFilters(q('assigned_to=none'))).toEqual({
      ok: true,
      filters: { assigned_to: 'none' },
    });
  });

  it.each([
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
