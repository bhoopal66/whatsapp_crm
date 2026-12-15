import { readFileSync } from 'node:fs';

import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

import {
  postTeamNote,
  TEAM_NOTE_BODY_MAX,
  TEAM_NOTE_SOURCE,
  teamNotesRefusal,
  UPTO_PATTERN,
} from './team-notes';

const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const OTHER_ACCOUNT = '99999999-9999-4999-8999-999999999999';
const ROOM = '33333333-3333-4333-8333-333333333333';
const OTHER_ROOM = '55555555-5555-4555-8555-555555555555';
const CHANNEL = '44444444-4444-4444-8444-444444444444';
const OTHER_CHANNEL = '66666666-6666-4666-8666-666666666666';
const MESSAGE = '77777777-7777-4777-8777-777777777777';
const UPTO = '2026-12-15T08:31:10.123456+00:00';

type Row = Record<string, unknown>;

/** A service-role stand-in: tables to read, and the post RPC. */
function fakeAdmin(tables: Record<string, Row[]>, post: unknown = MESSAGE) {
  const calls: { fn: string; args: Row }[] = [];
  const client = {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      const b = {
        select: () => b,
        eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), b),
        maybeSingle: async () => ({
          data:
            (tables[table] ?? []).filter((r) =>
              filters.every((f) => f(r))
            )[0] ?? null,
          error: null,
        }),
      };
      return b;
    },
    async rpc(fn: string, args: Row) {
      calls.push({ fn, args });
      return { data: post, error: null };
    },
  };
  return { client: client as unknown as SupabaseClient, calls };
}

const room = (over: Row = {}) => ({
  id: ROOM,
  account_id: ACCOUNT,
  channel_id: CHANNEL,
  ...over,
});
const channel = (over: Row = {}) => ({
  id: CHANNEL,
  account_id: ACCOUNT,
  kind: 'deal_room',
  ...over,
});
const input = {
  accountId: ACCOUNT,
  roomId: ROOM,
  channelId: CHANNEL,
  body: 'AI summary of 21 group messages\n\n- Bank asked for payslips',
  upto: UPTO,
};

describe('postTeamNote', () => {
  it("posts a system message into the room's own deal_room channel, with source and upto", async () => {
    const db = fakeAdmin({
      deal_rooms: [room()],
      chat_channels: [channel()],
    });
    await expect(postTeamNote(db.client, input)).resolves.toEqual({
      ok: true,
      messageId: MESSAGE,
    });
    expect(db.calls).toEqual([
      {
        fn: 'chat_post_system_message',
        args: {
          p_channel: CHANNEL,
          p_body: input.body,
          p_meta: { source: TEAM_NOTE_SOURCE, upto: UPTO },
        },
      },
    ]);
    expect(TEAM_NOTE_SOURCE).toBe('deal_room_summary');
  });

  it.each(['team', 'private', 'dm'])(
    'refuses a %s channel and posts nothing',
    async (kind) => {
      const db = fakeAdmin({
        deal_rooms: [room()],
        chat_channels: [channel({ kind })],
      });
      await expect(postTeamNote(db.client, input)).resolves.toEqual({
        ok: false,
        code: 'NOT_TEAM_NOTES',
      });
      expect(db.calls).toEqual([]);
    }
  );

  it("refuses another room's channel and another workspace's", async () => {
    // The channel passed is another room's: this room names its own.
    const otherRooms = fakeAdmin({
      deal_rooms: [room(), room({ id: OTHER_ROOM, channel_id: OTHER_CHANNEL })],
      chat_channels: [channel(), channel({ id: OTHER_CHANNEL })],
    });
    await expect(
      postTeamNote(otherRooms.client, { ...input, channelId: OTHER_CHANNEL })
    ).resolves.toEqual({ ok: false, code: 'NOT_TEAM_NOTES' });
    expect(otherRooms.calls).toEqual([]);

    // The room's channel sits in another workspace.
    const foreignChannel = fakeAdmin({
      deal_rooms: [room()],
      chat_channels: [channel({ account_id: OTHER_ACCOUNT })],
    });
    await expect(postTeamNote(foreignChannel.client, input)).resolves.toEqual({
      ok: false,
      code: 'NOT_TEAM_NOTES',
    });
    expect(foreignChannel.calls).toEqual([]);

    // The room is another workspace's: not found in the active one.
    const foreignRoom = fakeAdmin({
      deal_rooms: [room({ account_id: OTHER_ACCOUNT })],
      chat_channels: [channel({ account_id: OTHER_ACCOUNT })],
    });
    await expect(postTeamNote(foreignRoom.client, input)).resolves.toEqual({
      ok: false,
      code: 'ROOM_NOT_FOUND',
    });
    expect(foreignRoom.calls).toEqual([]);

    // The channel row is missing.
    const noChannel = fakeAdmin({ deal_rooms: [room()], chat_channels: [] });
    await expect(postTeamNote(noChannel.client, input)).resolves.toEqual({
      ok: false,
      code: 'NOT_TEAM_NOTES',
    });
  });

  it('refuses an empty or oversized body and an upto 436 cannot read', async () => {
    const db = fakeAdmin({ deal_rooms: [room()], chat_channels: [channel()] });
    for (const over of [
      { body: '   ' },
      { body: 'x'.repeat(TEAM_NOTE_BODY_MAX + 1) },
      { upto: '15/12/2026' },
      { upto: '2026-12-15' },
    ])
      await expect(
        postTeamNote(db.client, { ...input, ...over })
      ).resolves.toEqual({ ok: false, code: 'BAD_NOTE' });
    expect(db.calls).toEqual([]);
  });

  it('answers FAILED when the post does not return an id', async () => {
    const db = fakeAdmin(
      { deal_rooms: [room()], chat_channels: [channel()] },
      null
    );
    await expect(postTeamNote(db.client, input)).resolves.toEqual({
      ok: false,
      code: 'FAILED',
    });
  });
});

describe('teamNotesRefusal', () => {
  const want = { accountId: ACCOUNT, roomId: ROOM, channelId: CHANNEL };
  it('takes only the room’s own deal_room channel in the active workspace', () => {
    expect(teamNotesRefusal(room(), channel(), want)).toBeNull();
    expect(teamNotesRefusal(null, channel(), want)).toBe('ROOM_NOT_FOUND');
    expect(
      teamNotesRefusal(room({ channel_id: OTHER_CHANNEL }), channel(), want)
    ).toBe('NOT_TEAM_NOTES');
    expect(teamNotesRefusal(room(), channel({ id: OTHER_CHANNEL }), want)).toBe(
      'NOT_TEAM_NOTES'
    );
  });
});

describe('UPTO_PATTERN', () => {
  it("is 436's: agent_deal_room_summary_since reads the same shape", () => {
    const sql = readFileSync(
      'supabase/migrations/436_deal_room_summary_agent.sql',
      'utf8'
    );
    const m = /m\.meta ->> 'upto' ~ '([^']+)'/.exec(sql);
    expect(m?.[1]).toBe(UPTO_PATTERN.source);
    expect(UPTO_PATTERN.test(UPTO)).toBe(true);
    expect(UPTO_PATTERN.test('2026-12-15T08:31:10Z')).toBe(true);
  });
});
