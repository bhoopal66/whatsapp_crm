// ============================================================
// "Add a whole team" for the meeting and calendar invite pickers —
// the pure part.
//
// A team's people are its leader and its members. Choosing a team adds
// every one of them who can be invited, in one step. Only a listed
// member counts (the active workspace's staff, bank guests already
// left out by `useWorkspaceMembers`), never a deactivated one, and
// never the host / organiser: the same people the search would offer.
// The server re-checks every invitee; this only decides what to add.
// ============================================================

/** A team as the invite pickers read it (`teams` + `team_members`). */
export interface TeamWithPeople {
  id: string;
  name: string;
  leader_user_id: string | null;
  team_members: { user_id: string }[] | null;
}

export interface InvitableMember {
  user_id: string;
  deactivated_at?: string | null;
}

/** The people of a team: its leader, then its members, each once. */
export function teamPeople(team: TeamWithPeople): string[] {
  const out = new Set<string>();
  if (team.leader_user_id) out.add(team.leader_user_id);
  for (const m of team.team_members ?? []) out.add(m.user_id);
  return [...out];
}

/** The team's people who could be invited at all: listed, live, not
 *  excluded. Members' order. */
export function invitableTeamPeople(
  teamPeople: readonly string[],
  members: readonly InvitableMember[],
  exclude: readonly (string | null | undefined)[]
): string[] {
  const inTeam = new Set(teamPeople);
  const skip = new Set(exclude.filter((id): id is string => !!id));
  return members
    .filter(
      (m) => inTeam.has(m.user_id) && !m.deactivated_at && !skip.has(m.user_id)
    )
    .map((m) => m.user_id);
}

export interface TeamInviteResult {
  /** To append to the selection, in the members' order. */
  add: string[];
  /** Invitable and already selected. */
  already: number;
  /** In the team but not listed, deactivated or excluded. */
  notInvitable: number;
  /** Invitable and new, but past the cap. */
  overCap: number;
}

export function addTeamInvitees({
  teamPeople,
  members,
  selected,
  exclude,
  max,
}: {
  teamPeople: readonly string[];
  members: readonly InvitableMember[];
  selected: readonly string[];
  exclude: readonly (string | null | undefined)[];
  max: number;
}): TeamInviteResult {
  const invitable = invitableTeamPeople(teamPeople, members, exclude);
  const chosen = new Set(selected);
  const fresh = invitable.filter((id) => !chosen.has(id));
  const room = Math.max(0, max - selected.length);
  const add = fresh.slice(0, room);
  return {
    add,
    already: invitable.length - fresh.length,
    notInvitable: new Set(teamPeople).size - invitable.length,
    overCap: fresh.length - add.length,
  };
}

/** What the picker says after a pick, in order. */
export type TeamInviteNote =
  | { kind: 'added'; count: number }
  | { kind: 'allAlready' }
  | { kind: 'nobody' }
  | { kind: 'overCap'; count: number };

export function teamInviteNotes(result: TeamInviteResult): TeamInviteNote[] {
  const notes: TeamInviteNote[] = [];
  if (result.add.length > 0) {
    notes.push({ kind: 'added', count: result.add.length });
  } else if (result.overCap === 0) {
    notes.push(
      result.already > 0 ? { kind: 'allAlready' } : { kind: 'nobody' }
    );
  }
  if (result.overCap > 0)
    notes.push({ kind: 'overCap', count: result.overCap });
  return notes;
}
