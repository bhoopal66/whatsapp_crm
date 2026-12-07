// ============================================================
// GET /api/v1/members — the workspace's staff roster (scope
// members:read): each active member's user id, name, role, team (with
// its leader) and the teams they lead. See lib/api/v1/members.ts for
// what is and is not included.
//
// Filters: `?team_id=` (members of that team), `?role=` (one staff
// role). Not paginated: a workspace's staff fits in one answer, and
// the cap below is far above any real roster.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { MEMBER_COLUMNS, buildRoster, isStaffRole } from '@/lib/api/v1/members';
import { STAFF_ROLES } from '@/lib/auth/roles';
import { isUuid } from '@/lib/chat/mentions';

const MAX_MEMBERS = 2000;

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'members:read');
    const url = new URL(request.url);
    for (const key of ['team_id', 'role'])
      if (url.searchParams.getAll(key).length > 1)
        return fail('bad_request', `'${key}' may be given once`, 400);
    const teamId = url.searchParams.get('team_id');
    if (teamId !== null && !isUuid(teamId))
      return fail('bad_request', "'team_id' must be a uuid", 400);
    const role = url.searchParams.get('role');
    if (role !== null && !isStaffRole(role))
      return fail(
        'bad_request',
        `'role' must be one of ${STAFF_ROLES.join(', ')}`,
        400
      );

    const db = ctx.supabase;
    const [profiles, teams, memberships] = await Promise.all([
      db
        .from('profiles')
        .select(MEMBER_COLUMNS, { count: 'exact' })
        .eq('account_id', ctx.accountId)
        .in('account_role', [...STAFF_ROLES])
        .is('deactivated_at', null)
        .order('user_id')
        .limit(MAX_MEMBERS),
      db
        .from('teams')
        .select('id, name, leader_user_id', { count: 'exact' })
        .eq('account_id', ctx.accountId),
      db
        .from('team_members')
        .select('team_id, user_id', { count: 'exact' })
        .eq('account_id', ctx.accountId),
    ]);
    const failed = profiles.error ?? teams.error ?? memberships.error;
    if (failed) {
      console.error('[api/v1/members] list error:', failed.code);
      return fail('internal', 'Failed to list members', 500);
    }
    // The server's row cap (max_rows) cuts a read short without an
    // error: a partial roster is worse than none, so it is a failure.
    for (const [name, r] of [
      ['profiles', profiles],
      ['teams', teams],
      ['team_members', memberships],
    ] as const)
      if ((r.count ?? 0) > (r.data?.length ?? 0)) {
        console.error('[api/v1/members] truncated read:', name);
        return fail('internal', 'Failed to list members', 500);
      }

    let roster = buildRoster(
      profiles.data ?? [],
      teams.data ?? [],
      memberships.data ?? []
    );
    if (teamId) roster = roster.filter((m) => m.team?.id === teamId);
    if (role) roster = roster.filter((m) => m.role === role);
    return ok(roster);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
