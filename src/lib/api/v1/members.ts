// ============================================================
// The workspace's staff roster for GET /api/v1/members (members:read).
//
// Pure: the route reads three tables and this joins them. It answers
// "who works here, in which team, and who leads it", which the sales
// plugin otherwise had to guess from deal owners and chat assignees.
//
// Only what the dashboard already shows every member (044: "any member
// may READ the roster"): the auth user id (the same id a deal's owner,
// a task's assignee and a chat's assigned_to carry), the name, the
// role and the team. Never an email, phone number, department or
// anything from the person's profile beyond that. Bank guests are not
// staff and deactivated people cannot be assigned, so both are left out.
// ============================================================

import { STAFF_ROLES } from '@/lib/auth/roles';
import type { ApiPerson } from '@/lib/api/v1/deals';

export interface ApiTeamRef {
  id: string;
  name: string;
}

export interface ApiMember {
  /** The auth user id: deals' owner.user_id, tasks' assignee, assigned_to. */
  user_id: string;
  name: string | null;
  role: (typeof STAFF_ROLES)[number];
  /** The team the person is in (one per person, 044), or null. */
  team: (ApiTeamRef & { leader: ApiPerson | null }) | null;
  /** The teams this person leads, by name. */
  leads: ApiTeamRef[];
}

type Row = Record<string, unknown>;
const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

/** The profile columns the route reads: nothing else leaves the table. */
export const MEMBER_COLUMNS = 'user_id, full_name, account_role';

export const isStaffRole = (v: unknown): v is ApiMember['role'] =>
  typeof v === 'string' && (STAFF_ROLES as readonly string[]).includes(v);

/**
 * Join active staff profiles with the teams and team membership rows.
 * Ordered by name (unnamed last), then user id, so a page is stable.
 */
export function buildRoster(
  profiles: readonly Row[],
  teams: readonly Row[],
  memberships: readonly Row[]
): ApiMember[] {
  const nameOf = new Map<string, string | null>();
  for (const p of profiles) {
    const user = str(p.user_id);
    if (user && isStaffRole(p.account_role)) nameOf.set(user, str(p.full_name));
  }
  const teamById = new Map<string, Row>();
  for (const t of teams) {
    const id = str(t.id);
    if (id) teamById.set(id, t);
  }
  const teamOf = new Map<string, string>();
  for (const m of memberships) {
    const user = str(m.user_id);
    const team = str(m.team_id);
    if (user && team && teamById.has(team)) teamOf.set(user, team);
  }
  // A leader who has left (deactivated, or now a guest) is no one to
  // report to: shown as null, the same as a leaderless team.
  const leaderOf = (t: Row): ApiPerson | null => {
    const id = str(t.leader_user_id);
    return id && nameOf.has(id)
      ? { user_id: id, name: nameOf.get(id) ?? null }
      : null;
  };
  const ref = (t: Row): ApiTeamRef => ({
    id: t.id as string,
    name: (str(t.name) ?? '') as string,
  });

  const out: ApiMember[] = [];
  for (const p of profiles) {
    const user = str(p.user_id);
    if (!user || !isStaffRole(p.account_role)) continue;
    const teamId = teamOf.get(user);
    const team = teamId ? teamById.get(teamId)! : null;
    out.push({
      user_id: user,
      name: nameOf.get(user) ?? null,
      role: p.account_role,
      team: team ? { ...ref(team), leader: leaderOf(team) } : null,
      leads: teams
        .filter((t) => str(t.leader_user_id) === user)
        .map(ref)
        .sort(
          (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
        ),
    });
  }
  return out.sort((a, b) => {
    if (a.name === null || b.name === null)
      return a.name === b.name
        ? a.user_id.localeCompare(b.user_id)
        : a.name === null
          ? 1
          : -1;
    return a.name.localeCompare(b.name) || a.user_id.localeCompare(b.user_id);
  });
}
