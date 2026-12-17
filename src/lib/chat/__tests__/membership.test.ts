import { describe, expect, it } from 'vitest';

import {
  addCandidates,
  addRules,
  canRemoveMember,
  canSetRoles,
  leaveBlock,
  roleChange,
  sortMembers,
  type ChannelCtx,
} from '../membership';
import type { ChannelMember, ChannelRole, ChatPerson } from '../types';

const person = (
  userId: string,
  role: string,
  fullName = userId
): ChatPerson => ({
  userId,
  fullName,
  avatarUrl: null,
  role,
  bankCode: null,
  presenceStatus: null,
  lastSeenAt: null,
  deactivated: false,
  listed: true,
});
const member = (userId: string, role: ChannelRole): ChannelMember => ({
  channelId: 'c1',
  userId,
  role,
  joinedAt: '2026-10-01T00:00:00Z',
  lastReadAt: null,
  muted: false,
});

const people = [
  person('me', 'agent', 'Me'),
  person('ann', 'agent', 'Ann'),
  person('bob', 'team_leader', 'Bob'),
  person('gus', 'bank_guest', 'Gus'),
];
const byId = new Map(people.map((p) => [p.userId, p]));
const ctx = (o: Partial<ChannelCtx>): ChannelCtx => ({
  kind: 'private',
  archived: false,
  myRole: 'member',
  accountRole: 'agent',
  ...o,
});
const offered = (
  c: ChannelCtx,
  members: ChannelMember[] = [member('me', c.myRole ?? 'member')]
) => addCandidates(people, members, addRules(c)).map((p) => p.userId);

describe('addRules / addCandidates', () => {
  it('team: any non-guest adds non-guests, never a bank guest', () => {
    expect(offered(ctx({ kind: 'team', myRole: null }))).toEqual([
      'ann',
      'bob',
    ]);
    expect(offered(ctx({ kind: 'team', accountRole: 'owner' }))).not.toContain(
      'gus'
    );
  });

  it('private: a non-admin member who is a plain agent may add nobody', () => {
    const c = ctx({ myRole: 'member', accountRole: 'agent' });
    expect(addRules(c)).toEqual({
      staff: false,
      guests: false,
      block: 'notAdmin',
    });
    expect(offered(c)).toEqual([]);
  });

  it('private: a channel admin adds non-guests; a guest only with a leading workspace role', () => {
    expect(offered(ctx({ myRole: 'admin', accountRole: 'agent' }))).toEqual([
      'ann',
      'bob',
    ]);
    expect(
      offered(ctx({ myRole: 'admin', accountRole: 'team_leader' }))
    ).toEqual(['ann', 'bob', 'gus']);
  });

  it('private: a workspace admin who is no channel admin adds nobody, guests included (289)', () => {
    expect(offered(ctx({ myRole: 'member', accountRole: 'admin' }))).toEqual(
      []
    );
  });

  it('private: a non-member, a DM, a deal room, an archive and a guest add nobody', () => {
    expect(addRules(ctx({ myRole: null, accountRole: 'owner' })).block).toBe(
      'notMember'
    );
    expect(addRules(ctx({ kind: 'dm' })).block).toBe('dm');
    expect(addRules(ctx({ kind: 'deal_room' })).block).toBe('dealRoom');
    expect(addRules(ctx({ kind: 'team', archived: true })).block).toBe(
      'archived'
    );
    expect(
      addRules(ctx({ kind: 'team', accountRole: 'bank_guest' })).block
    ).toBe('guest');
  });

  it('skips people already in the channel, whatever the id case', () => {
    const c = ctx({ kind: 'team' });
    expect(
      offered(c, [member('ME', 'member'), member('Ann', 'member')])
    ).toEqual(['bob']);
  });
});

it('addCandidates leaves out somebody the viewer may not see (449)', () => {
  const some = [
    person('ann', 'agent'),
    { ...person('cy', 'agent'), listed: false },
  ];
  const rules = addRules(ctx({ kind: 'team' }));
  expect(addCandidates(some, [], rules).map((p) => p.userId)).toEqual(['ann']);
});

describe('canSetRoles / roleChange', () => {
  const roster = [
    member('me', 'admin'),
    member('ann', 'member'),
    member('gus', 'guest'),
  ];
  const full = (o: Partial<ChannelCtx>) => ({
    ...ctx({ myRole: 'admin', ...o }),
    members: roster,
    peopleById: byId,
    userId: 'me',
  });

  it('private needs a channel admin; team also lets a workspace owner/admin', () => {
    expect(canSetRoles(ctx({ myRole: 'admin' }))).toBe(true);
    expect(canSetRoles(ctx({ myRole: 'member', accountRole: 'owner' }))).toBe(
      false
    );
    expect(
      canSetRoles(ctx({ kind: 'team', myRole: null, accountRole: 'admin' }))
    ).toBe(true);
    expect(canSetRoles(ctx({ kind: 'team', myRole: 'member' }))).toBe(false);
    expect(canSetRoles(ctx({ kind: 'dm', myRole: 'admin' }))).toBe(false);
  });

  it('offers make-admin to members, nothing for guests, and blocks demoting the last admin', () => {
    expect(roleChange(roster[1], full({}))).toEqual({
      to: 'admin',
      block: null,
    });
    expect(roleChange(roster[2], full({}))).toBeNull();
    expect(roleChange(roster[0], full({}))).toEqual({
      to: 'member',
      block: 'lastAdmin',
    });
    expect(roleChange(roster[0], full({ kind: 'team' }))).toEqual({
      to: 'member',
      block: null,
    });
  });

  it('another channel admin only by a workspace owner/admin; a bank guest is never made admin (165)', () => {
    const two = {
      ...full({ kind: 'team' }),
      members: [member('me', 'admin'), member('ann', 'admin')],
    };
    const ann = member('ann', 'admin');
    // An agent channel admin: no menu for a co-admin, in private channels too.
    expect(roleChange(ann, two)).toBeNull();
    expect(roleChange(ann, { ...two, kind: 'private' })).toBeNull();
    // Stepping down yourself is still offered.
    expect(roleChange(member('me', 'admin'), two)).toEqual({
      to: 'member',
      block: null,
    });
    for (const accountRole of ['owner', 'admin'])
      expect(roleChange(ann, { ...two, accountRole })).toEqual({
        to: 'member',
        block: null,
      });
    // A bank guest holding a member row is never offered make-admin.
    expect(roleChange(member('gus', 'member'), full({}))).toBeNull();
    expect(
      roleChange(member('gus', 'member'), full({ accountRole: 'owner' }))
    ).toBeNull();
  });
});

describe('leaveBlock', () => {
  const base = {
    kind: 'private' as const,
    userId: 'me',
    peopleById: byId,
    dmMemberIds: [] as string[],
  };
  it('the last non-guest admin of a private channel cannot leave', () => {
    const members = [member('me', 'admin'), member('ann', 'member')];
    expect(leaveBlock({ ...base, myRole: 'admin', members })).toBe('lastAdmin');
    expect(
      leaveBlock({
        ...base,
        myRole: 'admin',
        members: [...members, member('bob', 'admin')],
      })
    ).toBeNull();
  });

  it('an admin who left the workspace does not count, as in SQL', () => {
    const members = [member('me', 'admin'), member('gone', 'admin')];
    expect(leaveBlock({ ...base, myRole: 'admin', members })).toBe('lastAdmin');
  });

  it('a non-member and the last DM member cannot leave; a team member can', () => {
    expect(leaveBlock({ ...base, myRole: null, members: [] })).toBe(
      'notMember'
    );
    expect(
      leaveBlock({
        ...base,
        kind: 'dm',
        myRole: 'member',
        members: [member('me', 'member')],
      })
    ).toBe('lastMember');
    expect(
      leaveBlock({
        ...base,
        kind: 'team',
        myRole: 'admin',
        members: [member('me', 'admin')],
      })
    ).toBeNull();
  });

  it('a DM opened by two people cannot be left; one of three can (273)', () => {
    const dm = {
      ...base,
      kind: 'dm' as const,
      myRole: 'member' as const,
      members: [member('me', 'member'), member('ann', 'member')],
    };
    expect(leaveBlock({ ...dm, dmMemberIds: ['ann', 'me'] })).toBe('dmPair');
    expect(leaveBlock({ ...dm, dmMemberIds: ['ann', 'bob', 'me'] })).toBeNull();
  });

  it('an archived channel can still be left, as chat_leave_channel allows (087)', () => {
    const archived: ChannelCtx = {
      kind: 'private',
      archived: true,
      myRole: 'member',
      accountRole: 'agent',
    };
    expect(
      leaveBlock({
        ...base,
        ...archived,
        members: [member('me', 'member'), member('ann', 'admin')],
      })
    ).toBeNull();
  });
});

it('sortMembers: admins, members, guests, by name', () => {
  const sorted = sortMembers(
    [
      member('gus', 'guest'),
      member('bob', 'member'),
      member('me', 'admin'),
      member('ann', 'member'),
    ],
    byId
  ).map((m) => m.userId);
  expect(sorted).toEqual(['me', 'ann', 'bob', 'gus']);
});

describe('canRemoveMember (091)', () => {
  const roster = (members: ChannelMember[]) => ({
    members,
    peopleById: byId,
    userId: 'me',
  });
  const ann = member('ann', 'member');

  it('lets a channel admin or workspace owner/admin remove someone else', () => {
    const team = [member('me', 'admin'), ann];
    expect(
      canRemoveMember(ann, { ...ctx({ myRole: 'admin' }), ...roster(team) })
    ).toBe(true);
    expect(
      canRemoveMember(ann, {
        ...ctx({ kind: 'team', myRole: null, accountRole: 'admin' }),
        ...roster([member('bob', 'admin'), ann]),
      })
    ).toBe(true);
    // A plain member, or an owner outside a private channel: no.
    expect(canRemoveMember(ann, { ...ctx({}), ...roster(team) })).toBe(false);
    expect(
      canRemoveMember(ann, {
        ...ctx({ myRole: null, accountRole: 'owner' }),
        ...roster([member('bob', 'admin'), ann]),
      })
    ).toBe(false);
  });

  it('never yourself, an archived channel, a DM, a deal room or a guest remover', () => {
    const team = [member('me', 'admin'), member('bob', 'admin'), ann];
    const admin = ctx({ myRole: 'admin', accountRole: 'owner' });
    expect(
      canRemoveMember(member('me', 'admin'), { ...admin, ...roster(team) })
    ).toBe(false);
    expect(
      canRemoveMember(ann, { ...admin, archived: true, ...roster(team) })
    ).toBe(false);
    for (const kind of ['dm', 'deal_room'] as const)
      expect(canRemoveMember(ann, { ...admin, kind, ...roster(team) })).toBe(
        false
      );
    expect(
      canRemoveMember(ann, {
        ...admin,
        accountRole: 'bank_guest',
        ...roster(team),
      })
    ).toBe(false);
  });

  it('hides the last admin who counts, on team channels too', () => {
    const admin = ctx({ kind: 'team', myRole: null, accountRole: 'admin' });
    const bob = member('bob', 'admin');
    expect(canRemoveMember(bob, { ...admin, ...roster([bob, ann]) })).toBe(
      false
    );
    // A guest admin or someone gone from the workspace does not count.
    expect(
      canRemoveMember(bob, {
        ...admin,
        ...roster([bob, member('gus', 'admin'), member('ghost', 'admin')]),
      })
    ).toBe(false);
    expect(
      canRemoveMember(bob, {
        ...admin,
        ...roster([bob, member('ann', 'admin')]),
      })
    ).toBe(true);
    // An agent channel admin cannot remove a co-admin (165); a member yes.
    const agentAdmin = ctx({ myRole: 'admin' });
    const both = roster([member('me', 'admin'), member('ann', 'admin')]);
    expect(
      canRemoveMember(member('ann', 'admin'), { ...agentAdmin, ...both })
    ).toBe(false);
    expect(
      canRemoveMember(member('ann', 'admin'), {
        ...agentAdmin,
        kind: 'team',
        ...both,
      })
    ).toBe(false);
    expect(
      canRemoveMember(member('ann', 'admin'), {
        ...agentAdmin,
        accountRole: 'admin',
        ...both,
      })
    ).toBe(true);
    // A guest member can be removed.
    expect(
      canRemoveMember(member('gus', 'guest'), {
        ...ctx({ myRole: 'admin' }),
        ...roster([member('me', 'admin'), member('gus', 'guest')]),
      })
    ).toBe(true);
  });
});
