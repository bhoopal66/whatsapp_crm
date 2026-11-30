import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  QUIET_MAX_DAYS,
  loadQuietChats,
  parseQuietChats,
  quietChatHref,
  quietFor,
} from './quiet';
import { filterWaitingChats } from './waiting';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ME = '33333333-3333-4333-8333-333333333333';
const NOW = Date.UTC(2026, 11, 1, 12);
const DAY = 86_400_000;

const raw = [
  {
    conversation_id: A,
    contact_name: 'Chen Wei',
    assigned_agent_id: ME,
    quiet_since: new Date(NOW - 5 * DAY).toISOString(),
    customer_ever_wrote: true,
    unassigned: false,
  },
  {
    conversation_id: B,
    contact_phone: '971500000001',
    assigned_agent_id: null,
    quiet_since: new Date(NOW - 2 * DAY).toISOString(),
    customer_ever_wrote: false,
  },
  { conversation_id: 'x', quiet_since: 'not a date' },
  null,
];

describe('parseQuietChats', () => {
  it('reads the rows most recently quiet first and drops bad ones', () => {
    const rows = parseQuietChats(raw);
    expect(rows.map((r) => r.conversationId)).toEqual([B, A]);
    expect(rows[0]).toMatchObject({
      unassigned: true,
      customerEverWrote: false,
      contactPhone: '971500000001',
    });
    expect(rows[1]).toMatchObject({
      unassigned: false,
      customerEverWrote: true,
    });
    expect(parseQuietChats('nope')).toEqual([]);
  });

  it('is filtered like the waiting list: own chats and unassigned ones', () => {
    const rows = parseQuietChats(raw);
    expect(
      filterWaitingChats(rows, { mode: 'own', userId: 'someone else' }).map(
        (r) => r.conversationId
      )
    ).toEqual([B]);
    expect(filterWaitingChats(rows, { mode: 'none', userId: ME })).toEqual([]);
    expect(
      filterWaitingChats(rows, { mode: 'all', userId: 'x', assignedTo: ME })
    ).toHaveLength(1);
  });
});

describe('the rest', () => {
  it('opens the chat with the restart asked for, and says how long', () => {
    expect(quietChatHref(A)).toBe(`/inbox?c=${A}&assist=restart`);
    expect(quietFor(parseQuietChats(raw)[1], NOW)).toEqual({
      unit: 'days',
      n: 5,
    });
  });

  it('asks for 48 hours to 30 days, and never throws', async () => {
    const rpc = vi.fn(async () => ({ data: raw, error: null }));
    const rows = await loadQuietChats({ rpc } as unknown as SupabaseClient, 7);
    expect(rpc).toHaveBeenCalledWith('worklist_quiet_chats', {
      p_limit: 7,
      p_min_hours: 48,
      p_max_days: QUIET_MAX_DAYS,
    });
    expect(rows).toHaveLength(2);
    const failing = {
      rpc: async () => ({ data: null, error: { code: '42883' } }),
    } as unknown as SupabaseClient;
    expect(await loadQuietChats(failing)).toBeNull();
    const throwing = {
      rpc: () => {
        throw new Error('x');
      },
    } as unknown as SupabaseClient;
    expect(await loadQuietChats(throwing)).toBeNull();
  });
});
