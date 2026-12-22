import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

import { setChannelKind } from '../api';
import {
  channelTypeOffer,
  keepCandidates,
  keepChanges,
  guestsInside,
  keepSplit,
} from '../channel-type';
import { toChatError } from '../errors';
import type { ChatPerson } from '../types';
import type { ManageCtx } from '../view';

const ALL = { create_team_channel: true, create_private_channel: true };
const ctx = (over: Partial<ManageCtx> = {}): ManageCtx => ({
  kind: 'team',
  archived: false,
  myRole: null,
  accountRole: 'admin',
  ...over,
});
const person = (userId: string, over: Partial<ChatPerson> = {}) =>
  ({
    userId,
    fullName: userId,
    avatarUrl: null,
    role: 'agent',
    bankCode: null,
    presenceStatus: null,
    lastSeenAt: null,
    deactivated: false,
    listed: true,
    ...over,
  }) as ChatPerson;

describe('channelTypeOffer', () => {
  it('offers an owner or admin the other type', () => {
    for (const accountRole of ['owner', 'admin'])
      expect(channelTypeOffer(ctx({ accountRole }), ALL)).toBe('private');
    expect(
      channelTypeOffer(ctx({ kind: 'private', myRole: 'member' }), ALL)
    ).toBe('team');
  });

  it("offers nothing to anyone else, the channel's own admin included", () => {
    for (const accountRole of ['team_leader', 'agent', 'viewer', 'bank_guest'])
      expect(
        channelTypeOffer(ctx({ accountRole, myRole: 'admin' }), ALL)
      ).toBeNull();
    expect(channelTypeOffer(ctx({ accountRole: null }), ALL)).toBeNull();
  });

  it('offers nothing on a private channel they are not in, a DM, a deal room or an archived one', () => {
    expect(channelTypeOffer(ctx({ kind: 'private' }), ALL)).toBeNull();
    for (const kind of ['dm', 'deal_room'] as const)
      expect(channelTypeOffer(ctx({ kind, myRole: 'admin' }), ALL)).toBeNull();
    expect(channelTypeOffer(ctx({ archived: true }), ALL)).toBeNull();
  });

  it('offers only a type the role may create (157)', () => {
    expect(
      channelTypeOffer(ctx(), { ...ALL, create_private_channel: false })
    ).toBeNull();
    expect(
      channelTypeOffer(ctx({ kind: 'private', myRole: 'admin' }), {
        ...ALL,
        create_team_channel: false,
      })
    ).toBeNull();
  });
});

describe('who can stay when a channel becomes private', () => {
  const people = [
    person('me', { role: 'admin' }),
    person('ann'),
    person('BOB'),
    person('gus', { role: 'bank_guest' }),
    person('old', { deactivated: true }),
  ];
  it('is any active colleague, never a bank guest; the admin stays anyway', () => {
    expect(keepCandidates(people, 'me', 'admin').map((p) => p.userId)).toEqual([
      'ann',
      'BOB',
    ]);
  });
  const list = keepCandidates(people, 'me', 'admin');
  const inside = (...ids: string[]) => ids.map((userId) => ({ userId }));

  it('starts with whoever is in the channel now', () => {
    expect(keepSplit(list, inside('me', 'bob', 'old'), {})).toEqual({
      staying: ['BOB'],
      leaving: [],
    });
  });
  it('names the members who go, and nobody it was not shown', () => {
    const members = inside('me', 'ann', 'bob', 'late');
    const changes = keepChanges(list, members, ['BOB']);
    expect(keepSplit(list, members, changes)).toEqual({
      staying: ['BOB'],
      leaving: ['ann'],
    });
    // With no staff list nobody is named, so the database stops the change.
    expect(keepSplit([], members, {})).toEqual({ staying: [], leaving: [] });
  });
  it('names a bank guest who was staff when they joined, to go', () => {
    expect(guestsInside(people, inside('me', 'GUS', 'ann'))).toEqual(['gus']);
    expect(guestsInside(people, inside('ann'))).toEqual([]);
  });
  it('keeps what was ticked by hand when the members are read again', () => {
    const changes = keepChanges(list, inside('bob'), []);
    expect(keepSplit(list, inside('bob', 'ann'), changes)).toEqual({
      staying: ['ann'],
      leaving: ['BOB'],
    });
  });
});

describe('chat_set_channel_kind (468)', () => {
  it('gets its parameters by name', async () => {
    const calls: unknown[] = [];
    const sb = {
      rpc: (fn: string, args: unknown) => {
        calls.push([fn, args]);
        return Promise.resolve({ data: null, error: null });
      },
    } as unknown as SupabaseClient;
    await setChannelKind(sb, {
      channelId: 'c1',
      kind: 'private',
      memberIds: ['ann'],
      leavingIds: ['bob'],
      posting: 'everyone',
    });
    expect(calls).toEqual([
      [
        'chat_set_channel_kind',
        {
          p_channel: 'c1',
          p_kind: 'private',
          p_member_ids: ['ann'],
          p_posting: 'everyone',
          p_leaving_ids: ['bob'],
        },
      ],
    ]);
  });

  // The wording is the contract with errors.ts, so it is read from the file.
  const sql = readFileSync(
    join(process.cwd(), 'supabase/migrations/468_chat_channel_type.sql'),
    'utf8'
  );
  it.each([
    ['bank guests are in this channel', '42501', 'guestsInChannel'],
    ['owner or admin role required', '42501', 'adminRequired'],
    ['the channel already has this type', '23505', 'conflict'],
    ['somebody joined the channel meanwhile', '23505', 'conflict'],
  ])('is refused with "%s"', (wording, code, key) => {
    const raised = [...sql.matchAll(/RAISE EXCEPTION '([^']*)'/g)]
      .map((m) => m[1])
      .filter((m) => m.includes(wording));
    expect(raised).toHaveLength(1);
    expect(toChatError({ code, message: raised[0] }).key).toBe(key);
  });
});
