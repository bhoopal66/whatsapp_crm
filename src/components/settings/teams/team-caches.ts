import {
  LIVE_TEAMS_CACHE_PREFIX,
  TEAM_ROSTER_CACHE_PREFIX,
  WORKSPACE_TEAMS_CACHE_PREFIX,
  invalidateCached,
} from '@/lib/client-cache';

/** Team membership and number allocation feed several caches. Settings →
 *  Teams calls this after a save, and so does "Add person" after it puts
 *  the new person in a team. */
export function invalidateTeamCaches() {
  // The inbox caches each leader's roster.
  invalidateCached(TEAM_ROSTER_CACHE_PREFIX);
  // The Live view's team filter.
  invalidateCached(LIVE_TEAMS_CACHE_PREFIX);
  // The meeting and calendar "add a whole team" pickers.
  invalidateCached(WORKSPACE_TEAMS_CACHE_PREFIX);
  // Allocations through a team change who works which number.
  invalidateCached('whatsapp-allocations:');
  invalidateCached('whatsapp-channels:');
}
