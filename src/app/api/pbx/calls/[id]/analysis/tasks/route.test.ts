// One of our next steps in a call's saved analysis becomes a follow-up
// task by the person's click: 404 for a call they cannot see, 403
// below an agent, the report read only after the access log accepted
// it, the step read from the saved report (never the request), only
// "us" steps, the team member on the call holding it when visible,
// and a second click finding the open task instead of filing another.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { createFakeDb, type FakeDb } from '@/lib/pbx/__tests__/fake-db';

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
vi.mock('@/lib/pbx/admin', async (orig) => ({
  ...(await orig<typeof import('@/lib/pbx/admin')>()),
  pbxServiceDb: () => mocks.service,
}));
vi.mock('next-intl/server', () => ({
  getLocale: vi.fn(async () => 'en'),
  getTranslations: vi.fn(
    async () => (key: string, v?: Record<string, string>) =>
      v ? `${key}:${Object.values(v).join('|')}` : key
  ),
}));

import { nextStepSourceRef } from '@/lib/call-analysis/next-step-task';

import { POST } from './route';

const A = '00000000-0000-4000-8000-00000000000a';
const CALL = '00000000-0000-4000-8000-000000000001';
const HIDDEN = '00000000-0000-4000-8000-000000000002';
const CONTACT = '00000000-0000-4000-8000-0000000000c1';
const AGENT = '00000000-0000-4000-8000-0000000000a1';
const LEAD = '00000000-0000-4000-8000-0000000000b1';
const call = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  account_id: A,
  recording_state: 'fetched',
  started_at: '2026-12-06T21:00:00.000Z',
  contact_id: CONTACT,
  remote_number: '971501234567',
  user_id: AGENT,
  ...extra,
});
const SAVED = {
  call_id: CALL,
  account_id: A,
  insights: {
    sentiment: { overall: 'positive', summary: '' },
    nextSteps: [
      { owner: 'customer', action: 'Send the trade licence', when: null },
      { owner: 'us', action: 'Send the fee schedule', when: 'by Thursday' },
    ],
  },
  coaching: null,
  agent_score: null,
  locale: 'en',
  created_at: '2026-12-06T22:00:00.000Z',
};

let rls: FakeDb;
let service: FakeDb;
let visible: string[] = [AGENT];

function as(role: AccountRole, userId = LEAD) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return { accountId: A, userId, role, supabase: rls.db };
  });
}

function setup(
  saved: Record<string, unknown> | null = SAVED,
  callExtra: Record<string, unknown> = {},
  tasks: Record<string, unknown>[] = []
) {
  rls = createFakeDb(
    { calls: [call(CALL, callExtra)], tasks },
    { visible_people_ids: async () => ({ data: visible, error: null }) }
  );
  service = createFakeDb({
    calls: [call(CALL, callExtra), call(HIDDEN)],
    call_recordings: [{ call_id: CALL, account_id: A, erased_at: null }],
    call_analyses: saved ? [saved] : [],
    call_access_log: [],
  });
  mocks.service = service.db;
}

const post = (body: unknown, id = CALL) =>
  POST(
    new Request(`https://crm.example.com/api/pbx/calls/${id}/analysis/tasks`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
const OURS = { step: 1, action: 'Send the fee schedule' };

beforeEach(() => {
  vi.clearAllMocks();
  visible = [AGENT];
  setup();
  as('team_leader');
});

describe('making a next step a task', () => {
  it('files our step for the team member on the call, after logging the read', async () => {
    const res = await post(OURS);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.existing).toBe(false);
    expect(rls.tables.tasks).toEqual([
      expect.objectContaining({
        account_id: A,
        title: 'Send the fee schedule',
        note: 'taskFrom:2026-12-07\ntaskWhen:by Thursday',
        kind: 'follow_up',
        source: 'manual',
        contact_id: CONTACT,
        assigned_to: AGENT,
        created_by: LEAD,
        due_at: null,
      }),
    ]);
    expect(service.tables.call_access_log).toEqual([
      expect.objectContaining({ call_id: CALL, action: 'transcript' }),
    ]);
  });

  it('keeps the task with the caller when the team member is not visible to them', async () => {
    visible = [];
    setup();
    await post(OURS);
    expect(rls.tables.tasks[0]).toMatchObject({ assigned_to: LEAD });
  });

  it('keeps the task with the caller on their own call', async () => {
    as('agent', AGENT);
    await post(OURS);
    expect(rls.tables.tasks[0]).toMatchObject({
      assigned_to: AGENT,
      created_by: AGENT,
    });
  });

  it('falls back to the caller when the team member can no longer hold a task', async () => {
    rls.fail('tasks', 'insert', { code: '23514', message: 'not staff' });
    const res = await post(OURS);
    expect(res.status).toBe(201);
    expect(rls.tables.tasks).toEqual([
      expect.objectContaining({ assigned_to: LEAD }),
    ]);
  });

  it('finds the open task on a second click instead of filing another', async () => {
    setup(SAVED, {}, [
      {
        id: 't-1',
        account_id: A,
        status: 'open',
        kind: 'follow_up',
        title: 'Send the fee schedule',
        source: 'manual',
        source_ref: nextStepSourceRef(CALL, 'Send the fee schedule'),
        contact_id: CONTACT,
        assigned_to: AGENT,
      },
    ]);
    const res = await post(OURS);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.task).toMatchObject({ id: 't-1', assigned_to: AGENT });
    expect(body.task).not.toHaveProperty('status');
    expect(body.state).toBe('open');
    expect(rls.tables.tasks).toHaveLength(1);
  });

  it('files a step of a call without a customer although another call has an open task of the same title', async () => {
    const OTHER = '00000000-0000-4000-8000-000000000009';
    setup(SAVED, { contact_id: null }, [
      {
        id: 't-other',
        account_id: A,
        status: 'open',
        kind: 'follow_up',
        title: 'Send the fee schedule',
        source: 'manual',
        source_ref: nextStepSourceRef(OTHER, 'Send the fee schedule'),
        contact_id: null,
      },
    ]);
    const res = await post(OURS);
    expect(res.status).toBe(201);
    expect(rls.tables.tasks).toHaveLength(2);
    expect(rls.tables.tasks[1]).toMatchObject({
      source_ref: nextStepSourceRef(CALL, 'Send the fee schedule'),
    });
  });

  it('does not file a step that was done already, and says so', async () => {
    setup(SAVED, {}, [
      {
        id: 't-done',
        account_id: A,
        status: 'done',
        title: 'Send the fee schedule',
        source: 'manual',
        source_ref: nextStepSourceRef(CALL, ' send the  FEE schedule '),
        assigned_to: AGENT,
      },
    ]);
    const res = await post(OURS);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ existing: true, state: 'done' });
    expect(rls.tables.tasks).toHaveLength(1);
  });

  it('answers with the row that won when two people file at the same moment (23505)', async () => {
    rls.fail('tasks', 'insert', { code: '23505', message: 'duplicate' });
    // The winner's row appears once the first lookup has come back empty.
    const realFrom = rls.db.from.bind(rls.db);
    let looked = 0;
    rls.db.from = ((table: string) => {
      if (table === 'tasks' && ++looked === 2)
        rls.tables.tasks.push({
          id: 't-won',
          account_id: A,
          status: 'open',
          title: 'Send the fee schedule',
          source: 'manual',
          source_ref: nextStepSourceRef(CALL, 'Send the fee schedule'),
          assigned_to: AGENT,
        });
      return realFrom(table);
    }) as typeof rls.db.from;
    const res = await post(OURS);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      existing: true,
      task: { id: 't-won' },
    });
  });

  it('files nothing and says so when the lookup fails', async () => {
    rls.fail('tasks', 'select', { code: '57014', message: 'timeout' });
    const res = await post(OURS);
    expect(res.status).toBe(500);
    expect(rls.tables.tasks).toEqual([]);
    expect(rls.log.filter((l) => l.op === 'insert')).toEqual([]);
  });

  it('is 403 customer_not_visible when the caller cannot see the customer', async () => {
    rls.fail('tasks', 'insert', { code: '42501', message: 'rls' });
    const res = await post(OURS);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('customer_not_visible');
    expect(rls.tables.tasks).toEqual([]);
  });

  it('does not blame the customer when the database lacks 463', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    rls.fail('tasks', 'insert', {
      code: '42501',
      message: "A task's reference is the system's",
      hint: 'SYSTEM_REFERENCE',
    });
    const res = await post(OURS);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('463'));
    error.mockRestore();
  });
});

describe('refusals', () => {
  it("refuses the customer's own step", async () => {
    const res = await post({ step: 0, action: 'Send the trade licence' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_ours');
    expect(rls.tables.tasks).toEqual([]);
  });

  it('refuses a step whose words changed since it was shown', async () => {
    const res = await post({ step: 1, action: 'Call the customer back' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('changed');
    expect(rls.tables.tasks).toEqual([]);
  });

  it('refuses a step that is not there, and a call with no analysis without logging', async () => {
    expect((await post({ step: 7, action: 'x' })).status).toBe(409);
    setup(null);
    const res = await post(OURS);
    expect(res.status).toBe(409);
    expect(service.tables.call_access_log).toEqual([]);
  });

  it('is 404 for a call the caller cannot see, with nothing logged or filed', async () => {
    expect((await post(OURS, HIDDEN)).status).toBe(404);
    expect(service.tables.call_access_log).toEqual([]);
    expect(rls.tables.tasks).toEqual([]);
  });

  it('is 403 below an agent', async () => {
    as('viewer');
    expect((await post(OURS)).status).toBe(403);
    expect(rls.tables.tasks).toEqual([]);
  });

  it('is 400 for a bad body', async () => {
    for (const body of [null, {}, { step: -1, action: 'x' }, { step: 1 }]) {
      expect((await post(body)).status).toBe(400);
    }
  });

  it('files nothing when the recording is not playable', async () => {
    service.fail('call_access_log', 'insert', {
      code: '55000',
      message: 'not playable',
    });
    const res = await post(OURS);
    expect(res.status).toBe(409);
    expect(rls.tables.tasks).toEqual([]);
  });
});
