import { describe, expect, it } from 'vitest';

import {
  addTeamInvitees,
  invitableTeamPeople,
  teamInviteNotes,
  teamPeople,
  type InvitableMember,
} from './team-invitees';

const members: InvitableMember[] = [
  { user_id: 'a' },
  { user_id: 'b' },
  { user_id: 'c', deactivated_at: '2026-11-01T00:00:00Z' },
  { user_id: 'd' },
  { user_id: 'host' },
  { user_id: 'e' },
];

describe('teamPeople', () => {
  it('is the leader and the members, each once', () => {
    expect(
      teamPeople({
        id: 't',
        name: 'Sales',
        leader_user_id: 'd',
        team_members: [{ user_id: 'b' }, { user_id: 'd' }, { user_id: 'a' }],
      })
    ).toEqual(['d', 'b', 'a']);
  });

  it('copes with no leader and no members', () => {
    expect(
      teamPeople({
        id: 't',
        name: 'X',
        leader_user_id: null,
        team_members: null,
      })
    ).toEqual([]);
  });
});

describe('invitableTeamPeople', () => {
  it('keeps listed, live, not excluded people in the members order', () => {
    expect(
      invitableTeamPeople(['e', 'c', 'host', 'zz', 'a'], members, [
        'host',
        null,
      ])
    ).toEqual(['a', 'e']);
  });
});

describe('addTeamInvitees', () => {
  const base = {
    teamPeople: ['e', 'b', 'c', 'host', 'ghost', 'a'],
    members,
    exclude: ['host'],
  };

  it('adds every invitable person not yet selected, in the members order', () => {
    expect(addTeamInvitees({ ...base, selected: ['b'], max: 100 })).toEqual({
      add: ['a', 'e'],
      already: 1,
      notInvitable: 3, // c deactivated, host excluded, ghost not listed
      overCap: 0,
    });
  });

  it('adds nothing when everyone is already selected', () => {
    expect(
      addTeamInvitees({ ...base, selected: ['a', 'b', 'e'], max: 100 })
    ).toMatchObject({ add: [], already: 3, overCap: 0 });
  });

  it('never goes past the cap and counts the rest', () => {
    expect(addTeamInvitees({ ...base, selected: ['d'], max: 3 })).toEqual({
      add: ['a', 'b'],
      already: 0,
      notInvitable: 3,
      overCap: 1,
    });
  });

  it('adds nothing when the selection is already at or over the cap', () => {
    expect(
      addTeamInvitees({ ...base, selected: ['d', 'x', 'y'], max: 2 })
    ).toMatchObject({ add: [], overCap: 3 });
  });
});

describe('teamInviteNotes', () => {
  it('says how many were added', () => {
    expect(
      teamInviteNotes({
        add: ['a', 'b'],
        already: 1,
        notInvitable: 0,
        overCap: 0,
      })
    ).toEqual([{ kind: 'added', count: 2 }]);
  });

  it('says everyone is already invited', () => {
    expect(
      teamInviteNotes({ add: [], already: 2, notInvitable: 1, overCap: 0 })
    ).toEqual([{ kind: 'allAlready' }]);
  });

  it('says nobody can be invited', () => {
    expect(
      teamInviteNotes({ add: [], already: 0, notInvitable: 2, overCap: 0 })
    ).toEqual([{ kind: 'nobody' }]);
  });

  it('adds the cap note, alone when nothing fit', () => {
    expect(
      teamInviteNotes({ add: ['a'], already: 0, notInvitable: 0, overCap: 4 })
    ).toEqual([
      { kind: 'added', count: 1 },
      { kind: 'overCap', count: 4 },
    ]);
    expect(
      teamInviteNotes({ add: [], already: 1, notInvitable: 0, overCap: 4 })
    ).toEqual([{ kind: 'overCap', count: 4 }]);
  });
});
