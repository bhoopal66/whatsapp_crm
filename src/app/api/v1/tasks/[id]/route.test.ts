// GET/PATCH /api/v1/tasks/{id}: needs tasks:read / tasks:write; a
// foreign task is 404; a stale write (409) and an assignee who cannot
// hold a task (400) write nothing; a good change writes only the fields
// given, scoped to the key's account.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  rows: {} as Record<string, unknown>,
  updates: [] as Record<string, unknown>[],
  written: [] as unknown[],
  calls: [] as [string, string, unknown[]][],
  taskReads: 0,
  deleted: false,
  updateError: null as { code: string } | null,
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { GET, PATCH } from './route';

const TASK = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';
const UPDATED = '2026-12-05T10:00:00+00:00';
const CHAT = '44444444-4444-4444-8444-444444444444';
const KEEP_NOT_PERSONAL = 'conversation_id.is.null,conversation.not.is.null';

const TASK_ROW = {
  id: TASK,
  kind: 'follow_up',
  title: 'Call back',
  note: null,
  status: 'open',
  due_at: null,
  contact_id: null,
  conversation_id: null,
  deal_id: null,
  assigned_to: null,
  source: 'api',
  created_by: null,
  created_at: '2026-12-01T10:00:00+00:00',
  updated_at: UPDATED,
  completed_at: null,
};

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      const chain = () => b;
      // PostgREST's answer to the personal-chat filter: a task whose chat
      // embed came back null (a personal chat) is left out.
      let personalHidden = false;
      for (const f of ['eq', 'in', 'is', 'or'])
        b[f] = (...args: unknown[]) => {
          m.calls.push([table, f, args]);
          if (f === 'or' && args[0] === KEEP_NOT_PERSONAL)
            personalHidden = true;
          return b;
        };
      Object.assign(b, {
        select: chain,
        update: (row: Record<string, unknown>) => {
          m.updates.push(row);
          return b;
        },
        maybeSingle: async () => {
          if (table === 'tasks' && m.deleted && m.taskReads++ > 0)
            return { data: null, error: null };
          const row = m.rows[table] as Record<string, unknown> | null;
          if (
            table === 'tasks' &&
            personalHidden &&
            row?.conversation_id &&
            row.conversation === null
          )
            return { data: null, error: null };
          return { data: m.rows[table] ?? null, error: null };
        },
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve(
            table === 'tasks' && m.updates.length
              ? { data: m.written, error: m.updateError }
              : { data: [], error: null }
          ).then(r),
      });
      return b;
    },
  };
}

const ctx = { params: Promise.resolve({ id: TASK }) };
const patch = (body: unknown) =>
  PATCH(
    new Request(`http://x/api/v1/tasks/${TASK}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
    ctx
  );
const json = async (res: Response) => ({
  status: res.status,
  body: await res.json(),
});

beforeEach(() => {
  vi.clearAllMocks();
  m.updates = [];
  m.written = [{ ...TASK_ROW, status: 'done', completed_at: UPDATED }];
  m.calls = [];
  m.taskReads = 0;
  m.deleted = false;
  m.updateError = null;
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
  m.rows = { tasks: TASK_ROW, profiles: { user_id: USER } };
});

describe('GET /api/v1/tasks/{id}', () => {
  it('reads one task with tasks:read, in the key account', async () => {
    const r = await json(
      await GET(new Request(`http://x/api/v1/tasks/${TASK}`), ctx)
    );
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'tasks:read'
    );
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ id: TASK, status: 'open' });
    expect(m.calls).toContainEqual(['tasks', 'eq', ['account_id', 'acct']]);
  });

  it('answers 404 for a malformed or unknown id', async () => {
    const bad = await GET(new Request('http://x'), {
      params: Promise.resolve({ id: 'nope' }),
    });
    expect(bad.status).toBe(404);
    m.rows.tasks = null;
    const missing = await GET(new Request('http://x'), ctx);
    expect(missing.status).toBe(404);
  });

  it('answers a task on a personal chat like an unknown id', async () => {
    m.rows.tasks = { ...TASK_ROW, conversation_id: CHAT, conversation: null };
    const r = await json(await GET(new Request('http://x'), ctx));
    expect(r.status).toBe(404);
    expect(r.body.error).toEqual({
      code: 'not_found',
      message: 'Task not found',
    });
    expect(m.calls).toContainEqual([
      'tasks',
      'is',
      ['conversation.personal_owner_id', null],
    ]);
  });

  it('still reads a task on a company chat', async () => {
    m.rows.tasks = {
      ...TASK_ROW,
      conversation_id: CHAT,
      conversation: { personal_owner_id: null },
    };
    const r = await json(await GET(new Request('http://x'), ctx));
    expect(r.status).toBe(200);
    expect(r.body.data.conversation_id).toBe(CHAT);
    expect(r.body.data).not.toHaveProperty('conversation');
  });
});

describe('PATCH /api/v1/tasks/{id} on a personal-chat task', () => {
  it('answers 404 and writes nothing', async () => {
    m.rows.tasks = { ...TASK_ROW, conversation_id: CHAT, conversation: null };
    const r = await json(await patch({ status: 'done' }));
    expect(r.status).toBe(404);
    expect(r.body.error.message).toBe('Task not found');
    expect(m.updates).toEqual([]);
  });
});

describe('PATCH /api/v1/tasks/{id}', () => {
  it('completes a task with tasks:write, writing only the status', async () => {
    const r = await json(await patch({ status: 'done' }));
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'tasks:write'
    );
    expect(r.status).toBe(200);
    expect(m.updates).toEqual([{ status: 'done' }]);
    expect(r.body.data).toMatchObject({
      status: 'done',
      completed_at: UPDATED,
    });
    expect(m.calls).toContainEqual(['tasks', 'eq', ['account_id', 'acct']]);
  });

  it('refuses a bad body without writing', async () => {
    const r = await json(await patch({ deal_id: TASK }));
    expect(r.status).toBe(400);
    expect(r.body.error.message).toBe("Unknown field 'deal_id'");
    expect(m.updates).toEqual([]);
  });

  it('answers 404 for a task of another account', async () => {
    m.rows.tasks = null;
    expect((await patch({ status: 'done' })).status).toBe(404);
    expect(m.updates).toEqual([]);
  });

  it('checks a new assignee holds tasks here, and refuses one who does not', async () => {
    m.rows.profiles = null;
    const r = await json(await patch({ assigned_to: USER }));
    expect(r.status).toBe(400);
    expect(m.updates).toEqual([]);
    expect(m.calls).toContainEqual([
      'profiles',
      'in',
      ['account_role', ['owner', 'admin', 'team_leader', 'agent']],
    ]);
    expect(m.calls).toContainEqual([
      'profiles',
      'is',
      ['deactivated_at', null],
    ]);
  });

  it('refuses a stale write (409) without writing', async () => {
    const r = await json(
      await patch({ status: 'done', if_updated_at: '2026-12-05T09:00:00Z' })
    );
    expect(r.status).toBe(409);
    expect(m.updates).toEqual([]);
  });

  it('writes with the same time in another format, guarded by updated_at', async () => {
    const r = await patch({
      status: 'done',
      if_updated_at: '2026-12-05T10:00:00.000Z',
    });
    expect(r.status).toBe(200);
    expect(m.calls).toContainEqual(['tasks', 'eq', ['updated_at', UPDATED]]);
  });

  it('answers 409 when the task changed between read and write', async () => {
    m.written = [];
    const r = await patch({ status: 'done', if_updated_at: UPDATED });
    expect(r.status).toBe(409);
  });

  it('answers 404 when the task was deleted meanwhile', async () => {
    m.written = [];
    m.deleted = true;
    expect((await patch({ status: 'done' })).status).toBe(404);
  });

  it("maps the guard's refusal to 400", async () => {
    m.updateError = { code: '23514' };
    const r = await json(await patch({ assigned_to: USER }));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('bad_request');
  });
});
