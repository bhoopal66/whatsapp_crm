import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_TASK_ERROR_CODES,
  agentTaskHandlers,
  type AgentTaskScope,
} from './handlers';

const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const OTHER_ACCOUNT = '99999999-9999-4999-8999-999999999999';
const USER = '11111111-1111-4111-8111-111111111111';
const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OTHER_SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const FLOW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const CONTACT = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const TASK = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const SINCE = '2026-12-10T08:00:00.000Z';
const NOW = new Date('2026-12-17T10:00:00Z');

type Row = Record<string, unknown>;
type Answer = { data?: unknown; error?: { message: string } | null };

/** Every call of both clients, in order. */
let log: string[] = [];

/** A stand-in supabase-js client: tables to read, rpcs and inserts scripted. */
class Fake {
  readonly queries: { table: string; ops: [string, unknown[]][] }[] = [];
  readonly inserts: { table: string; row: Row }[] = [];
  readonly rpcCalls: { fn: string; args: Row }[] = [];
  /** PostgREST's exact count of a list read. */
  counts: Record<string, number | null> = {};
  readError: Record<string, { message: string }> = {};
  insertAnswer: Answer = { data: { id: TASK } };
  constructor(
    readonly name: string,
    public tables: Record<string, Row[]> = {},
    public rpcs: Record<string, Answer> = {}
  ) {}
  get client(): SupabaseClient {
    return this as unknown as SupabaseClient;
  }
  async rpc(fn: string, args: Row = {}) {
    log.push(`${this.name}.rpc:${fn}`);
    this.rpcCalls.push({ fn, args });
    const a = this.rpcs[fn];
    if (!a) throw new Error(`unscripted rpc ${fn}`);
    return { data: a.data ?? null, error: a.error ?? null };
  }
  from(table: string) {
    log.push(`${this.name}.from:${table}`);
    const q = { table, ops: [] as [string, unknown[]][] };
    this.queries.push(q);
    const rows = () => this.tables[table] ?? [];
    const error = () => this.readError[table] ?? null;
    const b: Record<string, unknown> = {};
    for (const op of ['select', 'eq', 'gte', 'order', 'limit'])
      b[op] = (...a: unknown[]) => (q.ops.push([op, a]), b);
    b.maybeSingle = async () => ({ data: rows()[0] ?? null, error: error() });
    b.then = (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
      Promise.resolve({
        data: rows(),
        error: error(),
        count: table in this.counts ? this.counts[table] : rows().length,
      }).then(ok, ko);
    b.insert = (row: Row) => {
      log.push(`${this.name}.insert:${table}`);
      this.inserts.push({ table, row });
      const ib: Record<string, unknown> = {};
      ib.select = () => ib;
      ib.single = async () => ({
        data: this.insertAnswer.data ?? null,
        error: this.insertAnswer.error ?? null,
      });
      return ib;
    };
    return b;
  }
}

const notes = (items: Row[]) => ({
  summary: 'We met',
  key_points: [],
  decisions: [],
  action_items: items,
});

function setup(over: { session?: Row | null; flow?: Row | null } = {}) {
  const user = new Fake(
    'user',
    {
      notetaker_sessions:
        over.session === null
          ? []
          : [
              {
                id: SESSION,
                account_id: ACCOUNT,
                contact_id: CONTACT,
                notes_status: 'ready',
                notes: notes([
                  { task: 'Send the\noffer letter', owner: 'Sara', due: null },
                  { task: 'Call the bank', owner: null, due: '2026-12-20' },
                ]),
                ...over.session,
              },
            ],
      flows:
        over.flow === null
          ? []
          : [{ id: FLOW, account_id: ACCOUNT, name: 'Welcome', ...over.flow }],
    },
    { can_link_task: { data: true } }
  );
  const admin = new Fake('admin', {
    flow_runs: [{ current_node_key: 'ask_name' }],
  });
  admin.counts.flow_runs = 3;
  const handlers = (scope: Partial<AgentTaskScope> = {}) =>
    agentTaskHandlers({
      accountId: ACCOUNT,
      userId: USER,
      recordId: SESSION,
      userClient: user.client,
      admin: admin.client,
      deps: { now: () => NOW },
      ...scope,
    });
  return { user, admin, handlers };
}

const ctx = {} as never;
const meeting = (h: ReturnType<ReturnType<typeof setup>['handlers']>, i = 1) =>
  h.meeting_action_task({ sessionId: SESSION, itemIndex: i }, ctx);
const flow = (h: ReturnType<ReturnType<typeof setup>['handlers']>) =>
  h.flow_failure_task({ flowId: FLOW, since: SINCE }, ctx);

beforeEach(() => {
  log = [];
});

describe('meeting_action_task', () => {
  it("makes the item the approver's own follow-up task, on the meeting's contact, due the end of its date", async () => {
    const { user, admin, handlers } = setup();
    await expect(meeting(handlers())).resolves.toEqual({ taskId: TASK });
    expect(user.inserts).toEqual([
      {
        table: 'tasks',
        row: {
          title: 'Call the bank',
          note: null,
          kind: 'follow_up',
          source: 'manual',
          contact_id: CONTACT,
          conversation_id: null,
          deal_id: null,
          assigned_to: USER,
          due_at: '2026-12-20T19:59:59.000Z',
          account_id: ACCOUNT,
          created_by: USER,
        },
      },
    ]);
    expect(user.rpcCalls).toEqual([
      {
        fn: 'can_link_task',
        args: {
          p_task_id: null,
          p_account_id: ACCOUNT,
          p_contact_id: CONTACT,
          p_conversation_id: null,
          p_deal_id: null,
        },
      },
    ]);
    // Everything through the approver's own client; nothing as the service role.
    expect(log.filter((l) => l.startsWith('admin'))).toEqual([]);
    expect(admin.inserts).toEqual([]);
  });

  it('takes one line of the words, leaves out a due that is not an exact date', async () => {
    const { user, handlers } = setup();
    await meeting(handlers(), 0);
    expect(user.inserts[0].row).toMatchObject({
      title: 'Send the offer letter',
      due_at: null,
    });
  });

  it('links no contact the approver may not link, or that the check could not answer, and still makes the task', async () => {
    for (const answer of [
      { data: false },
      { data: null, error: { message: 'boom' } },
    ]) {
      const { user, handlers } = setup();
      user.rpcs.can_link_task = answer;
      await expect(meeting(handlers())).resolves.toEqual({ taskId: TASK });
      expect(user.inserts[0].row.contact_id).toBeNull();
    }
    const { user, handlers } = setup({ session: { contact_id: null } });
    await meeting(handlers());
    expect(user.rpcCalls).toEqual([]);
    expect(user.inserts[0].row.contact_id).toBeNull();
  });

  it('is NOT_FOUND for a session it cannot read, of another workspace, without ready notes, or an item past the notes', async () => {
    for (const [over, i] of [
      [{ session: null }, 1],
      [{ session: { account_id: OTHER_ACCOUNT } }, 1],
      [{ session: { notes_status: 'pending' } }, 1],
      [{ session: { notes: null } }, 1],
      [{}, 2],
      [{ session: { notes: notes([{ task: '  ', due: null }]) } }, 0],
    ] as const) {
      const { user, handlers } = setup(over);
      await expect(
        meeting(handlers(), i),
        JSON.stringify(over)
      ).rejects.toThrow('not_found');
      expect(user.inserts).toEqual([]);
    }
  });

  it('refuses arguments that do not name the proposal’s session, before any read', async () => {
    const { user, handlers } = setup();
    const h = handlers();
    for (const raw of [
      { sessionId: OTHER_SESSION, itemIndex: 1 },
      { sessionId: SESSION, itemIndex: 10 },
      { sessionId: SESSION, itemIndex: 1, task: 'x' },
    ])
      await expect(h.meeting_action_task(raw, ctx)).rejects.toThrow('bad_args');
    expect(log).toEqual([]);
    expect(user.inserts).toEqual([]);
  });

  it('is TASK_FAILED when the read or the insert fails (the policy refused it)', async () => {
    const broken = setup();
    broken.user.readError.notetaker_sessions = { message: 'boom' };
    await expect(meeting(broken.handlers())).rejects.toThrow('task_failed');
    const refused = setup();
    refused.user.insertAnswer = { error: { message: 'new row violates' } };
    await expect(meeting(refused.handlers())).rejects.toThrow('task_failed');
  });
});

describe('flow_failure_task', () => {
  const flowScope = { recordId: FLOW };

  it('makes a task for the approver to look at the flow, counted since the time, due tomorrow at 09:00', async () => {
    const { user, admin, handlers } = setup();
    await expect(flow(handlers(flowScope))).resolves.toEqual({ taskId: TASK });
    expect(user.inserts).toEqual([
      {
        table: 'tasks',
        row: {
          title:
            'Flow Welcome failed 3 times since 2026-12-10, last at step ask_name',
          note: null,
          kind: 'follow_up',
          source: 'manual',
          contact_id: null,
          conversation_id: null,
          deal_id: null,
          assigned_to: USER,
          due_at: '2026-12-18T05:00:00.000Z',
          account_id: ACCOUNT,
          created_by: USER,
        },
      },
    ]);
    // The flow is read as the approver first; then only the count and
    // the newest failed run's step, scoped to the flow and workspace.
    expect(log).toEqual([
      'user.from:flows',
      'admin.from:flow_runs',
      'user.from:tasks',
      'user.insert:tasks',
    ]);
    expect(admin.queries[0].ops).toEqual([
      ['select', ['current_node_key', { count: 'exact' }]],
      ['eq', ['account_id', ACCOUNT]],
      ['eq', ['flow_id', FLOW]],
      ['eq', ['status', 'failed']],
      ['gte', ['ended_at', SINCE]],
      ['order', ['ended_at', { ascending: false }]],
      ['limit', [1]],
    ]);
    // Never pauses, edits or archives the flow, never links a contact.
    expect(admin.inserts).toEqual([]);
    expect(user.rpcCalls).toEqual([]);
  });

  it('is CHANGED with no failed run since then', async () => {
    const { user, admin, handlers } = setup();
    admin.counts.flow_runs = 0;
    admin.tables.flow_runs = [];
    await expect(flow(handlers(flowScope))).rejects.toThrow('changed');
    expect(user.inserts).toEqual([]);
  });

  it('is NOT_FOUND for a flow it cannot read or of another workspace, before any service-role read', async () => {
    for (const over of [
      { flow: null },
      { flow: { account_id: OTHER_ACCOUNT } },
    ]) {
      log = [];
      const { user, handlers } = setup(over);
      await expect(flow(handlers(flowScope))).rejects.toThrow('not_found');
      expect(log).toEqual(['user.from:flows']);
      expect(user.inserts).toEqual([]);
    }
  });

  it('names no step when the newest failed run has none', async () => {
    const { user, admin, handlers } = setup();
    admin.counts.flow_runs = 1;
    admin.tables.flow_runs = [{ current_node_key: null }];
    await flow(handlers(flowScope));
    expect(user.inserts[0].row.title).toBe(
      'Flow Welcome failed 1 time since 2026-12-10'
    );
  });

  it('refuses arguments that do not name the proposal’s flow, and fails closed on a broken count', async () => {
    const { handlers } = setup();
    await expect(
      handlers().flow_failure_task({ flowId: FLOW, since: SINCE }, ctx)
    ).rejects.toThrow('bad_args');
    await expect(
      handlers(flowScope).flow_failure_task(
        { flowId: FLOW, since: '2026-12-10' },
        ctx
      )
    ).rejects.toThrow('bad_args');
    const broken = setup();
    broken.admin.readError.flow_runs = { message: 'boom' };
    await expect(flow(broken.handlers(flowScope))).rejects.toThrow(
      'task_failed'
    );
    expect(broken.user.inserts).toEqual([]);
  });
});

describe('AGENT_TASK_ERROR_CODES', () => {
  it('lists every code the handlers throw', () => {
    expect([...AGENT_TASK_ERROR_CODES].sort()).toEqual([
      'bad_args',
      'changed',
      'not_found',
      'task_failed',
    ]);
  });
});
