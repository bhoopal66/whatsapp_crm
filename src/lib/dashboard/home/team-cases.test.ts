import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  buildTeamCaseTable,
  loadTeamCases,
  parseTeamCaseCounts,
  teamCasesSince,
} from './team-cases';

const A = 'a0000000-0000-4000-8000-000000000001';
const B = 'a0000000-0000-4000-8000-000000000002';
const C = 'a0000000-0000-4000-8000-000000000003';
const names: Record<string, string> = { [A]: 'Omar', [B]: 'Sara' };

describe('team case counts', () => {
  it('starts today at local midnight, else 7 or 30 days back', () => {
    const now = new Date(2026, 10, 28, 15, 30);
    expect(teamCasesSince('today', now)).toEqual(new Date(2026, 10, 28));
    expect(teamCasesSince('7d', now)).toEqual(new Date(2026, 10, 22));
    expect(teamCasesSince('30d', now)).toEqual(new Date(2026, 9, 30));
  });

  it('parses the rows tolerantly', () => {
    expect(
      parseTeamCaseCounts([
        {
          agent_id: A,
          opened: '2',
          submitted: 1,
          open_new: 3,
          open_submitted: null,
        },
        { agent_id: null, opened: 5 },
        'junk',
      ])
    ).toEqual([
      { agentId: A, opened: 2, submitted: 1, openNew: 3, openSubmitted: 0 },
    ]);
    expect(parseTeamCaseCounts(null)).toEqual([]);
  });

  it('names, sorts busiest first, totals and drops empty rows', () => {
    const t = buildTeamCaseTable(
      [
        { agentId: A, opened: 1, submitted: 2, openNew: 0, openSubmitted: 1 },
        { agentId: B, opened: 3, submitted: 0, openNew: 2, openSubmitted: 0 },
        { agentId: C, opened: 1, submitted: 2, openNew: 0, openSubmitted: 0 },
        { agentId: 'z', opened: 0, submitted: 0, openNew: 0, openSubmitted: 0 },
      ],
      (id) => names[id] ?? null,
      'Former member'
    );
    expect(t.rows.map((r) => r.name)).toEqual([
      'Sara',
      'Former member',
      'Omar',
    ]);
    expect(t.total).toEqual({
      agentId: '',
      opened: 5,
      submitted: 4,
      openNew: 2,
      openSubmitted: 1,
    });
  });

  it('asks the database as the caller and says when 334 is missing', async () => {
    const rpc = vi.fn(async () => ({ data: [], error: null }));
    const since = new Date('2026-11-28T00:00:00Z');
    expect(
      await loadTeamCases({ rpc } as unknown as SupabaseClient, since)
    ).toEqual({
      status: 'ok',
      counts: [],
    });
    expect(rpc).toHaveBeenCalledWith('cases_team_counts', {
      p_since: '2026-11-28T00:00:00.000Z',
    });
    const missing = vi.fn(async () => ({
      data: null,
      error: { code: 'PGRST202' },
    }));
    expect(
      await loadTeamCases({ rpc: missing } as unknown as SupabaseClient, since)
    ).toEqual({ status: 'not_migrated' });
    const broken = vi.fn(async () => ({ data: null, error: { code: '500' } }));
    await expect(
      loadTeamCases({ rpc: broken } as unknown as SupabaseClient, since)
    ).rejects.toThrow();
  });
});
