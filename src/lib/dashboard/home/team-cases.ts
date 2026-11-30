import type { SupabaseClient } from '@supabase/supabase-js';

// ------------------------------------------------------------
// The home "New cases by team member" card (migration 356): for each
// person, the cases they opened and the cases submitted in the period,
// and the open cases they hold now, new and submitted. The counts come
// from cases_team_counts, which reads cases as the signed-in person: an
// agent sees their own row, a team leader their team, an admin everyone.
// ------------------------------------------------------------

export const TEAM_CASE_PERIODS = ['today', '7d', '30d'] as const;
export type TeamCasePeriod = (typeof TEAM_CASE_PERIODS)[number];

export interface TeamCaseCounts {
  agentId: string;
  opened: number;
  submitted: number;
  openNew: number;
  openSubmitted: number;
}

export interface TeamCaseRow extends TeamCaseCounts {
  name: string;
}

export interface TeamCaseTable {
  rows: TeamCaseRow[];
  total: TeamCaseCounts & { agentId: '' };
}

/**
 * Where the period starts: today from local midnight (the browser's
 * clock, as the dashboard's other "today" figures), else N days back.
 */
export function teamCasesSince(period: TeamCasePeriod, now: Date): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (period === '7d') start.setDate(start.getDate() - 6);
  if (period === '30d') start.setDate(start.getDate() - 29);
  return start;
}

const n = (v: unknown): number => {
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0;
};

/** The RPC's rows, tolerant of strings for numbers; bad rows dropped. */
export function parseTeamCaseCounts(data: unknown): TeamCaseCounts[] {
  if (!Array.isArray(data)) return [];
  const out: TeamCaseCounts[] = [];
  for (const r of data) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (typeof o.agent_id !== 'string' || !o.agent_id) continue;
    out.push({
      agentId: o.agent_id,
      opened: n(o.opened),
      submitted: n(o.submitted),
      openNew: n(o.open_new),
      openSubmitted: n(o.open_submitted),
    });
  }
  return out;
}

/**
 * Named rows, busiest first (most opened, then most submitted, then
 * name), with a total. A person with nothing in the period and nothing
 * open is left out. An unknown id (someone removed) keeps a row under
 * `unknownName`.
 */
export function buildTeamCaseTable(
  counts: readonly TeamCaseCounts[],
  nameOf: (userId: string) => string | null,
  unknownName: string
): TeamCaseTable {
  const rows = counts
    .filter((c) => c.opened + c.submitted + c.openNew + c.openSubmitted > 0)
    .map((c) => ({ ...c, name: nameOf(c.agentId)?.trim() || unknownName }))
    .sort(
      (a, b) =>
        b.opened - a.opened ||
        b.submitted - a.submitted ||
        a.name.localeCompare(b.name)
    );
  const total = rows.reduce(
    (t, r) => ({
      agentId: '' as const,
      opened: t.opened + r.opened,
      submitted: t.submitted + r.submitted,
      openNew: t.openNew + r.openNew,
      openSubmitted: t.openSubmitted + r.openSubmitted,
    }),
    {
      agentId: '' as const,
      opened: 0,
      submitted: 0,
      openNew: 0,
      openSubmitted: 0,
    }
  );
  return { rows, total };
}

export type TeamCasesLoad =
  | { status: 'ok'; counts: TeamCaseCounts[] }
  /** Migration 356 is not applied yet. */
  | { status: 'not_migrated' };

/** Reads the counts as the signed-in person (their own RLS client). */
export async function loadTeamCases(
  db: SupabaseClient,
  since: Date
): Promise<TeamCasesLoad> {
  const { data, error } = await db.rpc('cases_team_counts', {
    p_since: since.toISOString(),
  });
  if (error) {
    // PGRST202: the function does not exist (356 not applied).
    if (error.code === 'PGRST202' || error.code === '42883')
      return { status: 'not_migrated' };
    throw new Error('cases_team_counts failed');
  }
  return { status: 'ok', counts: parseTeamCaseCounts(data) };
}
