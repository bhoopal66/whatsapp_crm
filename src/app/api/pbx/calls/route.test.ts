import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import {
  createFakeDb,
  type FakeDb,
  type Row,
} from '@/lib/pbx/__tests__/fake-db';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  service: null as unknown,
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));

// A reviewer's contact names are read on the service role.
vi.mock('@/lib/pbx/admin', async (orig) => ({
  ...(await orig<typeof import('@/lib/pbx/admin')>()),
  pbxServiceDb: () => mocks.service,
}));

import { GET as list } from './route';
import { GET as summary } from './summary/route';

const A = '00000000-0000-4000-8000-00000000000a';
const C1 = '00000000-0000-4000-8000-000000000001';
const C2 = '00000000-0000-4000-8000-000000000002';
let rls: FakeDb;
let reviewer = false;
let visible: string[] = ['me'];
// visible_people_ids() (449): whom the caller may see by name.
let people: string[];

function as(role: AccountRole) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return { accountId: A, userId: 'me', role, supabase: rls.db };
  });
}
let n = 0;
const call = (p: Row): Row => ({
  id: `call-${++n}`,
  account_id: A,
  direction: 'inbound',
  status: 'answered',
  // Each a millisecond older than the one before it, so the list keeps
  // the order they were added in.
  started_at: new Date(
    Date.parse('2026-10-12T08:00:00.000Z') - n
  ).toISOString(),
  answered_at: null,
  ended_at: null,
  ring_seconds: 5,
  talk_seconds: 60,
  remote_number: '971501234567',
  extension: '201',
  contact_id: C1,
  user_id: 'me',
  peer_user_id: null,
  disposition: null,
  notes: null,
  recording_state: 'none',
  ...p,
});

beforeEach(() => {
  vi.clearAllMocks();
  n = 0;
  visible = ['me'];
  people = ['me', 'sara', 'omar'];
  reviewer = false;
  rls = createFakeDb(
    {
      calls: [],
      contacts: [{ id: C1, name: 'Ahmed Ali' }],
      profiles: [{ user_id: 'me', account_id: A, full_name: 'Sara' }],
    },
    // pbx_visible_user_ids(): the caller, plus a leader's team.
    {
      pbx_visible_user_ids: async () => ({ data: visible, error: null }),
      // pbx_sees_all_calls() (198): the caller's call-reviewer flag.
      pbx_sees_all_calls: async () => ({ data: reviewer, error: null }),
      visible_people_ids: async () => ({ data: people, error: null }),
    }
  );
  mocks.service = createFakeDb({
    contacts: [{ id: C1, account_id: A, name: 'Ahmed Ali' }],
  }).db;
  as('viewer');
});
afterEach(() => vi.useRealTimers());

const get = async (qs = '') => {
  const res = await list(
    new Request(`https://crm.example.com/api/pbx/calls?${qs}`)
  );
  return { status: res.status, body: await res.json() };
};
const ids = async (qs: string) =>
  ((await get(qs)).body.calls as { id: string }[]).map((c) => c.id);

/** What each `calls` select asked for: its columns and any count option. */
function watchCallReads() {
  const reads: { columns: string; count?: string }[] = [];
  const from = rls.db.from.bind(rls.db);
  vi.spyOn(rls.db, 'from').mockImplementation(((table: string) => {
    const query = from(table);
    if (table !== 'calls') return query;
    const select = query.select.bind(query) as (...a: unknown[]) => unknown;
    (query as unknown as { select: unknown }).select = (
      columns: string,
      options?: { count?: string }
    ) => {
      reads.push({ columns, count: options?.count });
      return select(columns, options);
    };
    return query;
  }) as typeof rls.db.from);
  return reads;
}

describe('GET /api/pbx/calls', () => {
  it('lists visible calls newest first, with names and the outcome', async () => {
    // An admin's lists hold everyone's calls (see 'whose calls' below).
    as('admin');
    rls.tables.calls.push(
      call({ started_at: '2026-10-11T08:00:00.000Z', notes: 'Wants a card' }),
      call({ contact_id: C2, user_id: 'other', disposition: 'call_back' }),
      call({ account_id: 'elsewhere' })
    );
    const { status, body } = await get('scope=all');
    expect(status).toBe(200);
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(body.calls).toEqual([
      expect.objectContaining({
        id: 'call-2',
        contactId: C2,
        contactName: null, // a contact the caller cannot see
        userId: 'other',
        userName: null,
        disposition: 'call_back',
      }),
      {
        id: 'call-1',
        direction: 'inbound',
        status: 'answered',
        startedAt: '2026-10-11T08:00:00.000Z',
        answeredAt: null,
        endedAt: null,
        ringSeconds: 5,
        talkSeconds: 60,
        remoteNumber: '971501234567',
        extension: '201',
        contactId: C1,
        contactName: 'Ahmed Ali',
        doNotContactAt: null,
        doNotContactReason: null,
        userId: 'me',
        userName: 'Sara',
        rangNames: [],
        disposition: null,
        notes: 'Wants a card',
        recordingState: 'none',
        recordingDeleted: false,
        legalHold: false,
      },
    ]);
  });

  it("carries the PBX's own call id, so a live call can be told apart", async () => {
    rls.tables.calls.push(call({ pbx_call_id: '1730100000.42' }));
    const { body } = await get('scope=all');
    expect(body.calls).toEqual([
      expect.objectContaining({ id: 'call-1', pbxCallId: '1730100000.42' }),
    ]);
  });

  it('names everyone a missed call rang, as profiled in this workspace', async () => {
    rls.tables.profiles.push(
      { user_id: 'faisal', account_id: A, full_name: 'Faisal' },
      // The same login's profile in another workspace is not this one's.
      { user_id: 'faisal', account_id: 'elsewhere', full_name: 'F. Other' },
      { user_id: 'omar', account_id: 'elsewhere', full_name: 'Omar' }
    );
    rls.tables.calls.push(
      call({
        status: 'no_answer',
        user_id: null,
        meta: { rang_user_ids: ['me', 'faisal', 'omar'] },
      })
    );
    const { body } = await get();
    expect(body.calls[0]).toMatchObject({
      userName: null,
      rangNames: ['Sara', 'Faisal'],
    });
  });

  it('carries a visible contact’s do-not-contact stamp and reason, so Call back is disabled', async () => {
    const C3 = '00000000-0000-4000-8000-000000000003';
    rls.tables.contacts = [
      {
        id: C1,
        name: 'Ahmed Ali',
        do_not_contact_at: '2026-10-01T09:00:00.000Z',
        do_not_contact_reason: 'Asked on the phone',
      },
      // A reason left behind without a stamp is not do-not-contact.
      {
        id: C3,
        name: 'Mona',
        do_not_contact_at: null,
        do_not_contact_reason: 'Old note',
      },
    ];
    rls.tables.calls.push(
      call({ status: 'no_answer', talk_seconds: 0 }),
      call({ contact_id: C3, status: 'no_answer', talk_seconds: 0 }),
      // The caller cannot see C2: nothing of its consent comes back.
      call({ contact_id: C2, status: 'no_answer', talk_seconds: 0 }),
      call({ contact_id: null, status: 'no_answer', talk_seconds: 0 })
    );
    const { status, body } = await get('scope=missed');
    expect(status).toBe(200);
    const pick = (c: Record<string, unknown>) => ({
      id: c.id,
      contactId: c.contactId,
      doNotContactAt: c.doNotContactAt,
      doNotContactReason: c.doNotContactReason,
    });
    expect((body.calls as Record<string, unknown>[]).map(pick)).toEqual([
      {
        id: 'call-1',
        contactId: C1,
        doNotContactAt: '2026-10-01T09:00:00.000Z',
        doNotContactReason: 'Asked on the phone',
      },
      {
        id: 'call-2',
        contactId: C3,
        doNotContactAt: null,
        doNotContactReason: null,
      },
      {
        id: 'call-3',
        contactId: C2,
        doNotContactAt: null,
        doNotContactReason: null,
      },
      {
        id: 'call-4',
        contactId: null,
        doNotContactAt: null,
        doNotContactReason: null,
      },
    ]);
  });

  it("says whether a fetched call's audio was deleted or is on legal hold", async () => {
    rls.tables.calls.push(
      call({ id: 'k-kept', recording_state: 'fetched' }),
      call({ id: 'k-gone', recording_state: 'fetched' }),
      call({ id: 'k-held', recording_state: 'fetched' })
    );
    rls.tables.call_recordings = [
      { call_id: 'k-kept', legal_hold: false, erased_at: null },
      {
        call_id: 'k-gone',
        legal_hold: false,
        erased_at: '2026-10-12T00:00:00Z',
      },
      { call_id: 'k-held', legal_hold: true, erased_at: null },
    ];
    as('agent');
    const res = await list(new Request('http://x/api/pbx/calls'));
    const byId = Object.fromEntries(
      ((await res.json()).calls as Record<string, unknown>[]).map((c) => [
        c.id,
        [c.recordingDeleted, c.legalHold],
      ])
    );
    expect(byId).toEqual({
      'k-kept': [false, false],
      'k-gone': [true, false],
      'k-held': [false, true],
    });
  });

  it('filters by scope, contact, dates and limit', async () => {
    // An admin's lists hold everyone's calls (see 'whose calls' below).
    as('admin');
    rls.tables.calls.push(
      call({
        user_id: 'other',
        peer_user_id: 'me',
        started_at: '2026-10-01T00:00:00.000Z',
      }),
      call({ user_id: 'other', status: 'no_answer' }),
      call({
        user_id: 'other',
        status: 'voicemail',
        answered_at: '2026-10-12T08:00:05Z',
      }),
      call({ direction: 'outbound', status: 'no_answer', contact_id: C2 })
    );
    expect(await ids('scope=mine')).toEqual(['call-4', 'call-1']);
    // call-3: a live frame said answered, its final status says missed (098).
    expect(await ids('scope=missed')).toEqual(['call-2', 'call-3']);
    expect(await ids(`contactId=${C2}`)).toEqual(['call-4']);
    expect(await ids('to=2026-10-02T00:00:00Z')).toEqual(['call-1']);
    expect(await ids('from=2026-10-02T00:00:00Z&limit=1')).toHaveLength(1);
    expect((await get('scope=team')).status).toBe(400);
    expect((await get('limit=500')).status).toBe(400);
  });

  it('narrows to one person with userId, within the scope, and refuses a bad id', async () => {
    // An admin's lists hold everyone's calls (see 'whose calls' below).
    as('admin');
    const U = '00000000-0000-4000-8000-0000000000bb';
    rls.tables.calls.push(
      call({ user_id: U }),
      call({ user_id: 'other' }),
      call({
        user_id: U,
        status: 'no_answer',
        started_at: '2026-10-12T09:00:00.000Z',
      })
    );
    expect(await ids(`scope=all&userId=${U}`)).toEqual(['call-3', 'call-1']);
    expect(await ids(`scope=missed&userId=${U}`)).toEqual(['call-3']);
    expect(await ids(`scope=all`)).toHaveLength(3);
    expect((await get('scope=all&userId=nope')).status).toBe(400);
  });

  it('narrows to external calls and to a list of people, and refuses bad ones', async () => {
    // An admin's lists hold everyone's calls (see 'whose calls' below).
    as('admin');
    const U = '00000000-0000-4000-8000-0000000000bb';
    const V = '00000000-0000-4000-8000-0000000000cc';
    rls.tables.calls.push(
      call({ user_id: U }),
      call({ user_id: U, direction: 'internal' }),
      call({ user_id: V, direction: 'outbound' }),
      call({ user_id: 'other' })
    );
    const sorted = async (qs: string) => (await ids(qs)).sort();
    expect(await sorted('scope=all&direction=external')).toEqual([
      'call-1',
      'call-3',
      'call-4',
    ]);
    expect(await sorted(`scope=all&userIds=${U},${V}`)).toEqual([
      'call-1',
      'call-2',
      'call-3',
    ]);
    expect(
      await sorted(`scope=all&userIds=${U},${V}&direction=external`)
    ).toEqual(['call-1', 'call-3']);
    expect((await get('scope=all&userIds=nope')).status).toBe(400);
    expect((await get(`scope=all&userIds=${U},x`)).status).toBe(400);
    expect((await get('scope=all&direction=internal')).status).toBe(400);
    expect(
      (await get(`scope=all&userIds=${Array(201).fill(U).join(',')}`)).status
    ).toBe(400);
  });

  it('counts a call I answered a leg of as mine, after a transfer too', async () => {
    rls.tables.calls.push(
      call({
        user_id: 'other',
        direction: 'outbound',
        meta: { answered_user_ids: ['other', 'me'] },
      }),
      call({ user_id: 'other', meta: { answered_user_ids: ['other'] } })
    );
    expect(await ids('scope=mine')).toEqual(['call-1']);
  });

  it('counts a call that rang me as mine, by a jsonb containment PostgREST accepts', async () => {
    rls.tables.calls.push(
      call({ user_id: 'other', meta: { rang_user_ids: ['x', 'me'] } }),
      call({
        user_id: 'other',
        status: 'no_answer',
        meta: { rang_user_ids: ['me'] },
      }),
      call({
        user_id: 'other',
        status: 'no_answer',
        meta: { rang_user_ids: ['x'] },
      }),
      call({ user_id: 'other', status: 'no_answer', meta: null })
    );
    const ors: string[] = [];
    const from = rls.db.from.bind(rls.db);
    vi.spyOn(rls.db, 'from').mockImplementation(((table: string) => {
      const query = from(table);
      const q = query as unknown as { or: (expr: string) => unknown };
      const or = q.or.bind(q);
      q.or = (expr: string) => (ors.push(expr), or(expr));
      return query;
    }) as typeof rls.db.from);
    expect(await ids('scope=mine')).toEqual(['call-1', 'call-2']);
    expect(ors).toEqual([
      'user_id.eq.me,peer_user_id.eq.me,meta->rang_user_ids.cs.["me"],meta->answered_user_ids.cs.["me"]',
    ]);
    expect(await ids('scope=my_missed')).toEqual(['call-2']);
    // Below admin the wider lists are people's calls too: here only mine.
    expect(await ids('scope=missed')).toEqual(['call-2']);
    expect(await ids('')).toEqual(['call-1', 'call-2']);
    expect(await ids('scope=all')).toEqual(['call-1', 'call-2']);
    as('admin');
    expect(await ids('scope=missed')).toEqual(['call-2', 'call-3', 'call-4']);
    expect(await ids('scope=all')).toHaveLength(4);
  });

  it('names both extensions of a call between colleagues, by the mapping now', async () => {
    as('agent');
    rls.tables.profiles.push({
      user_id: 'ali',
      account_id: A,
      full_name: 'Ali',
    });
    rls.tables.pbx_extensions = [
      { account_id: A, extension: '2100', user_id: 'ali' },
      { account_id: A, extension: '2122', user_id: null },
      { account_id: 'elsewhere', extension: '2122', user_id: 'x' },
    ];
    rls.tables.calls.push(
      // Stored as on live: the callee as both user and peer.
      call({
        direction: 'internal',
        remote_number: null,
        contact_id: null,
        extension: '2122',
        user_id: 'me',
        peer_user_id: 'me',
        meta: {
          cdr_legs: [
            {
              uid: 'u',
              status: 'ANSWERED',
              started_at: null,
              call_seconds: 9,
              talk_seconds: 5,
              extension: '2122',
              peer: '2100',
              direction: 'internal',
            },
          ],
        },
      }),
      call({ direction: 'outbound' })
    );
    const { body } = await get('scope=mine');
    const by = (d: string) =>
      (body.calls as { direction: string }[]).find((c) => c.direction === d);
    expect(by('internal')).toMatchObject({
      party: {
        from: { extension: '2122', userId: null, name: null },
        to: { extension: '2100', userId: 'ali', name: 'Ali' },
      },
    });
    // Customer calls carry no sides.
    expect(by('outbound')).not.toHaveProperty('party');
  });

  describe('whose calls the Calls page lists', () => {
    const T1 = '00000000-0000-4000-8000-0000000000d1';
    const OUT = '00000000-0000-4000-8000-0000000000d9';
    beforeEach(() => {
      rls.tables.calls.push(
        call({ user_id: 'me' }),
        call({ user_id: T1 }),
        call({ user_id: null, peer_user_id: T1, direction: 'internal' }),
        call({
          user_id: null,
          status: 'no_answer',
          meta: { rang_user_ids: [T1] },
        }),
        // Someone outside the team, on a customer RLS lets the caller
        // see (113): the customer page's rule, not the Calls page's.
        call({ user_id: OUT, contact_id: C2 }),
        call({ user_id: null, status: 'no_answer', contact_id: C2 })
      );
    });

    it('an agent: only their own, on every list', async () => {
      as('agent');
      expect(await ids('scope=all')).toEqual(['call-1']);
      expect(await ids('scope=missed')).toEqual([]);
      expect(await ids('scope=mine')).toEqual(['call-1']);
    });

    it("a team leader: their own and their team's, never the rest", async () => {
      as('team_leader');
      visible = ['me', T1];
      expect(await ids('scope=all')).toEqual([
        'call-1',
        'call-2',
        'call-3',
        'call-4',
      ]);
      expect(await ids('scope=missed')).toEqual(['call-4']);
    });

    it('an agent who is a call reviewer: everyone, with no team filter', async () => {
      as('agent');
      reviewer = true;
      const asked = () =>
        rls.log.filter((e) => e.table === 'rpc:pbx_visible_user_ids').length;
      expect(await ids('scope=all')).toHaveLength(6);
      expect(await ids('scope=missed')).toEqual(['call-4', 'call-6']);
      expect(asked()).toBe(0);
    });

    it('an admin: everyone, without asking who is visible', async () => {
      as('admin');
      const asked = () =>
        rls.log.filter((e) => e.table === 'rpc:pbx_visible_user_ids').length;
      expect(await ids('scope=all')).toHaveLength(6);
      expect(await ids('scope=missed')).toEqual(['call-4', 'call-6']);
      expect(asked()).toBe(0);
    });

    it('a customer’s calls are not narrowed (the customer page)', async () => {
      as('agent');
      expect(await ids(`contactId=${C2}&scope=all`)).toEqual([
        'call-5',
        'call-6',
      ]);
    });

    it('lists nothing when the database names nobody', async () => {
      as('team_leader');
      visible = [];
      expect((await get('scope=all')).body).toEqual({ calls: [] });
    });
  });

  describe('paging past a full list', () => {
    const uuid = (k: number) =>
      `00000000-0000-4000-8000-0000000001${String(k).padStart(2, '0')}`;
    beforeEach(() => {
      // Five calls of one instant, then one a microsecond-trimmed second
      // earlier: the id alone orders the five.
      for (let k = 1; k <= 5; k++)
        rls.tables.calls.push(
          call({ id: uuid(k), started_at: '2026-10-12T08:00:00.123456+00:00' })
        );
      rls.tables.calls.push(
        call({ id: uuid(9), started_at: '2026-10-12T07:59:59+00:00' })
      );
    });

    it('says when more exist, and continues without skipping or doubling one', async () => {
      const seen: string[] = [];
      let next = '';
      const truncated: boolean[] = [];
      for (let p = 0; p < 3; p++) {
        const { body } = await get(`limit=2${next}`);
        seen.push(...body.calls.map((c: { id: string }) => c.id));
        truncated.push(body.truncated);
        const last = body.calls.at(-1);
        next = `&before=${encodeURIComponent(last.startedAt)}&beforeId=${last.id}`;
      }
      expect(seen).toEqual([5, 4, 3, 2, 1, 9].map(uuid));
      expect(truncated).toEqual([true, true, false]);
      expect((await get('limit=6')).body.truncated).toBe(false);
    });

    it('refuses half a cursor, or one it did not give', async () => {
      const at = encodeURIComponent('2026-10-12T08:00:00.123456+00:00');
      for (const qs of [
        `before=${at}`,
        `beforeId=${uuid(1)}`,
        `before=yesterday&beforeId=${uuid(1)}`,
        `before=${at},id.is.null&beforeId=${uuid(1)}`,
        `before=${at}&beforeId=x`,
      ])
        expect((await get(qs)).status).toBe(400);
    });
  });

  describe('a missed call’s task', () => {
    const missed = (p: Row = {}) =>
      call({
        status: 'no_answer',
        user_id: null,
        meta: { rang_user_ids: ['sara', 'me'] },
        ...p,
      });
    const task = (p: Row): Row => ({
      account_id: A,
      source: 'pbx',
      kind: 'missed_call',
      status: 'open',
      assigned_to: null,
      completed_by: null,
      updated_at: '2026-10-12T08:05:00.000Z',
      source_ref: null,
      meta: {},
      ...p,
    });
    const tasksOf = async (qs: string) =>
      ((await get(qs)).body.calls as { id: string; task?: unknown }[]).map(
        (c) => [c.id, c.task]
      );
    let service: FakeDb;
    beforeEach(() => {
      service = createFakeDb({
        profiles: [
          { user_id: 'sara', account_id: A, full_name: 'Sara' },
          { user_id: 'omar', account_id: A, full_name: 'Omar' },
          { user_id: 'sara', account_id: 'elsewhere', full_name: 'S. Other' },
        ],
        tasks: [],
      });
      mocks.service = service.db;
    });

    it('says who holds it, whose it is not, on my own missed calls', async () => {
      // RLS shows the caller no task of Sara's.
      rls.tables.calls.push(missed(), missed(), missed(), missed(), missed());
      service.tables.tasks.push(
        task({ source_ref: 'call:call-1', assigned_to: 'sara' }),
        // A repeat call, folded into the open task.
        task({
          source_ref: 'call:older',
          assigned_to: 'sara',
          meta: { call_ids: ['older', 'call-2'] },
        }),
        task({
          source_ref: 'call:call-3',
          status: 'done',
          assigned_to: 'sara',
          completed_by: 'omar',
        }),
        // A call closed it (process.ts): no one completed it by hand.
        task({
          source_ref: 'call:call-4',
          status: 'done',
          assigned_to: 'sara',
          meta: { spoke_user_id: 'omar' },
        })
      );
      const want = [
        ['call-1', { status: 'open', name: 'Sara' }],
        ['call-2', { status: 'open', name: 'Sara' }],
        ['call-3', { status: 'done', name: 'Omar' }],
        ['call-4', { status: 'done', name: 'Omar' }],
        ['call-5', null],
      ];
      expect((await tasksOf('scope=my_missed')).sort()).toEqual(want);
      as('admin');
      expect((await tasksOf('scope=missed')).sort()).toEqual(want);
      // Other lists have no badge, and read no task.
      service.log.length = 0;
      expect((await tasksOf('scope=mine'))[0][1]).toBeUndefined();
      expect(service.log).toEqual([]);
    });

    it('keeps the status but not the name of somebody the caller may not see (449)', async () => {
      people = ['me', 'sara'];
      rls.tables.calls.push(missed(), missed());
      service.tables.tasks.push(
        task({ source_ref: 'call:call-1', assigned_to: 'sara' }),
        task({ source_ref: 'call:call-2', assigned_to: 'omar' })
      );
      expect((await tasksOf('scope=my_missed')).sort()).toEqual([
        ['call-1', { status: 'open', name: 'Sara' }],
        ['call-2', { status: 'open', name: null }],
      ]);
    });

    it('is this account’s PBX task only, and nothing of a call the caller cannot see', async () => {
      rls.tables.calls.push(missed(), missed({ meta: {}, id: 'hidden' }));
      service.tables.tasks.push(
        task({ source_ref: 'call:call-1', account_id: 'elsewhere' }),
        task({ source_ref: 'call:call-1', source: 'automation' }),
        task({ source_ref: 'call:hidden', assigned_to: 'sara' })
      );
      const { body } = await get('scope=my_missed');
      expect(await tasksOf('scope=my_missed')).toEqual([['call-1', null]]);
      expect(JSON.stringify(body)).not.toContain('hidden');
    });

    it('fails the list, rather than list calls without badges, when the read fails', async () => {
      rls.tables.calls.push(missed());
      service.fail('tasks', 'select', { message: 'down' });
      expect((await get('scope=my_missed')).status).toBe(403); // toErrorResponse
    });
  });

  it('refuses a bank guest', async () => {
    as('bank_guest');
    expect((await get()).status).toBe(403);
  });

  describe('scope=unrouted', () => {
    const D1 = '97142000001';
    const D2 = '97142000002';
    beforeEach(() => {
      // The numbers reach back 30 days from now: pin it.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-13T12:00:00.000Z'));
      rls.tables.calls.push(
        call({
          did_number: D1,
          meta: { unrouted: true },
          started_at: '2026-10-12T06:00:00.000Z',
        }),
        call({
          did_number: D2,
          meta: { unrouted: true, contact_candidates: [C1, C2] },
          started_at: '2026-10-12T07:00:00.000Z',
        }),
        // Erased: calls_guard keeps the flag and the dialled number only.
        call({
          did_number: D1,
          meta: { unrouted: true },
          remote_number: null,
          erased_at: '2026-10-12T09:30:00.000Z',
          started_at: '2026-10-12T09:00:00.000Z',
        }),
        // Routed calls, the newest of all.
        call({ did_number: '97142000003', started_at: '2026-10-12T10:00:00Z' }),
        call({ meta: { unrouted: false }, started_at: '2026-10-12T11:00:00Z' })
      );
    });

    it('is refused below admin', async () => {
      for (const role of ['viewer', 'agent', 'team_leader'] as const) {
        as(role);
        expect((await get('scope=unrouted')).status).toBe(403);
        expect((await get('scope=all')).status).toBe(200);
      }
      for (const role of ['admin', 'owner'] as const) {
        as(role);
        expect((await get('scope=unrouted')).status).toBe(200);
      }
    });

    it('filters the flag in the query, so the limit counts unrouted calls only', async () => {
      as('admin');
      const { body } = await get('scope=unrouted&limit=3');
      expect((body.calls as { id: string }[]).map((c) => c.id)).toEqual([
        'call-3',
        'call-2',
        'call-1',
      ]);
      expect(body.calls[0]).toMatchObject({
        remoteNumber: null,
        didNumber: D1,
        contactName: 'Ahmed Ali',
      });
      expect(await ids('scope=unrouted&limit=1')).toEqual(['call-3']);
    });

    it('sums up every unrouted call by dialled number, past the listed page', async () => {
      as('owner');
      const numbers = [
        { didNumber: D1, calls: 2, lastAt: '2026-10-12T09:00:00.000Z' },
        { didNumber: D2, calls: 1, lastAt: '2026-10-12T07:00:00.000Z' },
      ];
      expect((await get('scope=unrouted')).body.numbers).toEqual(numbers);
      expect((await get('scope=unrouted&limit=1')).body.numbers).toEqual(
        numbers
      );
      expect(
        (await get('scope=unrouted&from=2026-10-12T08:00:00Z')).body.numbers
      ).toEqual([
        { didNumber: D1, calls: 1, lastAt: '2026-10-12T09:00:00.000Z' },
      ]);
      expect((await get('scope=all')).body.numbers).toBeUndefined();
    });

    const unrouted = (p: Row) => call({ meta: { unrouted: true }, ...p });

    describe('the window the numbers cover', () => {
      const D4 = '97142000004';
      beforeEach(() => {
        as('admin');
        // The window opens at 12:00 on 13 September.
        rls.tables.calls.push(
          unrouted({ did_number: D4, started_at: '2026-08-20T08:00:00.000Z' }),
          unrouted({ did_number: D4, started_at: '2026-08-21T08:00:00.000Z' }),
          unrouted({ did_number: D1, started_at: '2026-09-13T11:59:59.000Z' }),
          unrouted({ did_number: D1, started_at: '2026-09-13T12:00:00.000Z' })
        );
      });

      it('is the last 30 days when the request names no start, whether or not the list is cut short', async () => {
        // limit=200 lists every unrouted call; limit=1 cuts the list short
        // and the numbers are read apart. Neither counts the older calls.
        for (const limit of [200, 1]) {
          expect(
            (await get(`scope=unrouted&limit=${limit}`)).body.numbers
          ).toEqual([
            { didNumber: D1, calls: 3, lastAt: '2026-10-12T09:00:00.000Z' },
            { didNumber: D2, calls: 1, lastAt: '2026-10-12T07:00:00.000Z' },
          ]);
        }
        // The list itself is not bounded.
        expect((await get('scope=unrouted&limit=200')).body.calls).toHaveLength(
          7
        );
      });

      it('reaches back as far as a start the request names', async () => {
        for (const limit of [200, 1]) {
          expect(
            (
              await get(
                `scope=unrouted&limit=${limit}&from=2026-08-01T00:00:00Z`
              )
            ).body.numbers
          ).toEqual([
            { didNumber: D1, calls: 4, lastAt: '2026-10-12T09:00:00.000Z' },
            { didNumber: D2, calls: 1, lastAt: '2026-10-12T07:00:00.000Z' },
            { didNumber: D4, calls: 2, lastAt: '2026-08-21T08:00:00.000Z' },
          ]);
        }
      });
    });

    describe('the numbers’ reads', () => {
      beforeEach(() => {
        as('admin');
        rls.tables.calls.length = 0;
      });

      it('ask for no exact count, and stop at the first short page', async () => {
        for (let i = 0; i < 1500; i++)
          rls.tables.calls.push(
            unrouted({ did_number: D1, started_at: '2026-10-12T08:00:00.000Z' })
          );
        const reads = watchCallReads();
        const { body } = await get('scope=unrouted&limit=1');
        expect(body.numbers).toEqual([
          { didNumber: D1, calls: 1500, lastAt: '2026-10-12T08:00:00.000Z' },
        ]);
        // The list, then two pages of the numbers (1,000 and 500 calls).
        expect(
          reads.map((r) => r.columns === 'did_number, started_at')
        ).toEqual([false, true, true]);
        expect(reads.filter((r) => r.count)).toEqual([]);
      });

      it('stop at ten pages, keeping the latest calls', async () => {
        for (let i = 0; i < 500; i++)
          rls.tables.calls.push(
            unrouted({ did_number: D2, started_at: '2026-10-01T08:00:00.000Z' })
          );
        for (let i = 0; i < 10_000; i++)
          rls.tables.calls.push(
            unrouted({ did_number: D1, started_at: '2026-10-12T08:00:00.000Z' })
          );
        const reads = watchCallReads();
        const { body } = await get('scope=unrouted&limit=1');
        expect(
          reads.filter((r) => r.columns === 'did_number, started_at')
        ).toHaveLength(10);
        // The 500 oldest calls are the ones left unread.
        expect(body.numbers).toEqual([
          { didNumber: D1, calls: 10_000, lastAt: '2026-10-12T08:00:00.000Z' },
        ]);
      }, 30_000);
    });
  });
});

describe('GET /api/pbx/calls/summary', () => {
  const sum = async (qs = '') => {
    const res = await summary(
      new Request(`https://crm.example.com/api/pbx/calls/summary?${qs}`)
    );
    return { status: res.status, body: await res.json() };
  };

  it('counts this month from midnight on the 1st, Dubai time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 00:30 on 1 October in Dubai, still 30 September in UTC.
    vi.setSystemTime(new Date('2026-09-30T20:30:00.000Z'));
    rls.tables.calls.push(
      call({ started_at: '2026-09-30T19:59:59.000Z' }), // 23:59:59 on the 30th
      call({ started_at: '2026-09-30T20:00:00.000Z', talk_seconds: 30 }),
      call({
        started_at: '2026-09-30T20:10:00.000Z',
        status: 'no_answer',
        talk_seconds: null,
      }),
      call({
        started_at: '2026-09-30T20:20:00.000Z',
        contact_id: C2,
        status: 'busy',
        direction: 'outbound',
        talk_seconds: null,
      })
    );
    expect((await sum()).body).toEqual({
      total: 3,
      answered: 1,
      missed: 1,
      talkSeconds: 30,
    });
    expect((await sum(`contactId=${C1}`)).body).toEqual({
      total: 2,
      answered: 1,
      missed: 1,
      talkSeconds: 30,
    });
    // In UTC it is still September: all four.
    expect((await sum('tz=UTC')).body.total).toBe(4);
    expect((await sum('tz=Mars/Base')).status).toBe(400);
    expect((await sum('contactId=x')).status).toBe(400);
  });

  it('pages past PostgREST’s row cap', async () => {
    for (let i = 0; i < 2500; i++)
      rls.tables.calls.push(call({ started_at: new Date().toISOString() }));
    expect((await sum()).body).toMatchObject({ total: 2500, answered: 2500 });
    expect(rls.log.filter((l) => l.table === 'calls')).toHaveLength(3);
  });
});
