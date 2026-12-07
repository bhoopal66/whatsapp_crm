// Calls in the public API: a call is its log line, never its note,
// recording or PBX ids; the list's filters are checked before a query.
import { describe, expect, it } from 'vitest';

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  CALL_COLUMNS,
  parseCallFilters,
  personalConversationIds,
  serializeCall,
} from './calls';
import { NO_PEOPLE } from './deals';

const U = '33333333-3333-4333-8333-333333333333';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'call-1',
  direction: 'inbound',
  status: 'answered',
  disposition: 'interested',
  remote_number: '+971501234567',
  did_number: '+97142000000',
  user_id: U,
  contact_id: 'c1',
  conversation_id: null,
  deal_id: null,
  started_at: '2026-12-05T08:00:00+00:00',
  answered_at: '2026-12-05T08:00:05+00:00',
  ended_at: '2026-12-05T08:03:00+00:00',
  ring_seconds: 5,
  talk_seconds: 175,
  recording_state: 'fetched',
  created_at: '2026-12-05T08:00:00+00:00',
  ...over,
});

describe('CALL_COLUMNS', () => {
  it.each(['notes', 'meta', 'pbx_call_id', 'pbx_uid', 'connection_id'])(
    'never selects %s',
    (col) => {
      expect(CALL_COLUMNS.split(', ')).not.toContain(col);
    }
  );
});

describe('serializeCall', () => {
  it('answers the log line, the agent named', () => {
    const people = {
      ...NO_PEOPLE,
      nameOfUser: new Map([[U, 'Sara']]),
    };
    expect(serializeCall(row(), people)).toEqual({
      id: 'call-1',
      direction: 'inbound',
      status: 'answered',
      missed: false,
      disposition: 'interested',
      remote_number: '+971501234567',
      our_number: '+97142000000',
      agent: { user_id: U, name: 'Sara' },
      contact_id: 'c1',
      conversation_id: null,
      deal_id: null,
      started_at: '2026-12-05T08:00:00+00:00',
      answered_at: '2026-12-05T08:00:05+00:00',
      ended_at: '2026-12-05T08:03:00+00:00',
      ring_seconds: 5,
      talk_seconds: 175,
      recording: 'fetched',
    });
  });

  it('marks an unanswered inbound call missed, never an outbound one', () => {
    expect(serializeCall(row({ status: 'no_answer' }), NO_PEOPLE).missed).toBe(
      true
    );
    expect(
      serializeCall(
        row({ status: 'no_answer', direction: 'outbound' }),
        NO_PEOPLE
      ).missed
    ).toBe(false);
  });

  it("never names a staff member's personal chat", () => {
    const personal = new Set(['conv-personal']);
    expect(
      serializeCall(
        row({ conversation_id: 'conv-personal' }),
        NO_PEOPLE,
        personal
      ).conversation_id
    ).toBeNull();
    expect(
      serializeCall(
        row({ conversation_id: 'conv-company' }),
        NO_PEOPLE,
        personal
      ).conversation_id
    ).toBe('conv-company');
  });

  it('carries nothing it did not select', () => {
    const out = serializeCall(
      row({ notes: 'customer is upset', meta: { x: 1 } }),
      NO_PEOPLE
    ) as unknown as Record<string, unknown>;
    expect(out.notes).toBeUndefined();
    expect(out.meta).toBeUndefined();
  });
});

describe('parseCallFilters', () => {
  const p = (q: string) => parseCallFilters(new URLSearchParams(q));

  it('reads every filter, normalising times', () => {
    expect(
      p(
        `contact_id=${U}&agent=${U}&direction=inbound&status=no_answer&missed=true&since=2026-12-01T00:00:00%2B04:00&until=2026-12-05T00:00:00Z`
      )
    ).toEqual({
      ok: true,
      filters: {
        contact_id: U,
        agent: U,
        direction: 'inbound',
        status: 'no_answer',
        missed: true,
        since: '2026-11-30T20:00:00.000Z',
        until: '2026-12-05T00:00:00.000Z',
      },
    });
  });

  it.each([
    ['contact_id=abc', "'contact_id' must be a uuid"],
    ['direction=internal', "'direction' must be inbound or outbound"],
    ['missed=yes', "'missed' must be true or false"],
    ['since=2026-12-01', "'since' must be an ISO 8601 time with a time zone"],
    ['status=closed', expect.stringContaining("'status' must be one of")],
  ])('refuses %s', (q, message) => {
    expect(p(q)).toEqual({ ok: false, message });
  });
});

describe('parseCallFilters times are strict', () => {
  it.each(['x+0400', '12/05/2026 Z', '2026-02-30T00:00:00Z', '2026-12-05'])(
    'refuses since=%s rather than listing everything',
    (v) => {
      expect(parseCallFilters(new URLSearchParams({ since: v }))).toEqual({
        ok: false,
        message: "'since' must be an ISO 8601 time with a time zone",
      });
    }
  );
});

describe('personalConversationIds', () => {
  /** A `conversations` read that answers `result`, recording its filters. */
  function db(result: { data: unknown; error: unknown }) {
    const calls: unknown[][] = [];
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'not']) {
      chain[m] = (...args: unknown[]) => {
        calls.push([m, ...args]);
        return chain;
      };
    }
    chain.then = (resolve: (v: unknown) => unknown) => resolve(result);
    return {
      calls,
      client: { from: () => chain } as unknown as SupabaseClient,
    };
  }

  it('asks once for the distinct ids, in the account, personal only', async () => {
    const { client, calls } = db({ data: [{ id: 'b' }], error: null });
    const got = await personalConversationIds(client, 'acct', [
      'a',
      'b',
      'a',
      null,
      undefined,
    ]);
    expect([...got]).toEqual(['b']);
    expect(calls).toEqual([
      ['select', 'id'],
      ['eq', 'account_id', 'acct'],
      ['in', 'id', ['a', 'b']],
      ['not', 'personal_owner_id', 'is', null],
    ]);
  });

  it('asks nothing when no call has a chat', async () => {
    const { client, calls } = db({ data: [], error: null });
    expect((await personalConversationIds(client, 'acct', [null])).size).toBe(
      0
    );
    expect(calls).toEqual([]);
  });

  it('hides every chat id when the check cannot be read', async () => {
    const { client } = db({ data: null, error: { code: '57014' } });
    const got = await personalConversationIds(client, 'acct', ['a', 'b']);
    expect([...got].sort()).toEqual(['a', 'b']);
  });
});
