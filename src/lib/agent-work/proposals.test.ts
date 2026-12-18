import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The case Assistant's real handlers run behind the real gate; only the
// case stores (and the brain sink) below them are stand-ins, as in
// lib/case-assist/handlers.test.ts.
const m = vi.hoisted(() => ({
  load: vi.fn(),
  setStage: vi.fn(),
  addNote: vi.fn(),
  createTask: vi.fn(),
  assemble: vi.fn(),
  lastStageMoveId: vi.fn(),
  record: vi.fn(),
  /** The deal room summary's handler, and the scope it was built with. */
  summarise: vi.fn(),
  roomScopes: [] as unknown[],
  /** Phase 4a's task handlers, and the scopes they were built with. */
  meetingTask: vi.fn(),
  flowTask: vi.fn(),
  taskScopes: [] as unknown[],
  /** One answer for the next hold (the first router.execute), then real. */
  holdAnswer: null as RouterResult | null,
}));

vi.mock('@/lib/cases/http', () => {
  class CaseHttpError extends Error {
    constructor(
      readonly status: number,
      msg: string
    ) {
      super(msg);
    }
  }
  return { CaseHttpError, loadCaseForCaller: m.load };
});
vi.mock('@/lib/cases/server', () => ({
  caseStore: () => ({
    setStage: m.setStage,
    lastStageMoveId: m.lastStageMoveId,
    stagesFor: async () => [],
  }),
  caseNotesStore: () => ({ add: m.addNote }),
  caseSlaStore: () => ({ timers: async () => [] }),
  caseToolsStore: () => ({
    checklist: async () => ({ items: [], missing: [] }),
    createTitledTask: m.createTask,
    hasLiveWithdrawal: async () => false,
  }),
}));
// The real case Assistant router, except that a test may script what the
// hold (its first execute) answers: a stand-in for a broken layer.
vi.mock('@/lib/case-assist/router', async (orig) => {
  const real = await orig<typeof import('@/lib/case-assist/router')>();
  return {
    ...real,
    createCaseAssistRouter: (
      ...a: Parameters<typeof real.createCaseAssistRouter>
    ) => {
      const r = real.createCaseAssistRouter(...a);
      const answer = m.holdAnswer;
      m.holdAnswer = null;
      if (!answer) return r;
      let first = true;
      return {
        ...r,
        router: {
          execute: async (...e: Parameters<typeof r.router.execute>) => {
            if (!first) return r.router.execute(...e);
            first = false;
            return answer;
          },
        },
      };
    },
  };
});
vi.mock('@/lib/brain/sink', () => ({
  brainSink: () => ({ record: m.record }),
  stageChangedEvent: () => null,
}));
vi.mock('@/lib/case-files/assembly', () => ({ assembleCaseFile: m.assemble }));
// The deal room summary's handler is its own module's to test
// (lib/deal-room-summary/handlers.test.ts); here only its scope and its
// answer, behind the real gate and the real registry.
vi.mock('@/lib/deal-room-summary/handlers', async (orig) => {
  const real = await orig<typeof import('@/lib/deal-room-summary/handlers')>();
  return {
    ...real,
    dealRoomSummaryHandlers: (scope: unknown) => {
      m.roomScopes.push(scope);
      return { deal_room_summarise: m.summarise };
    },
  };
});
// Phase 4a's task handlers are their own module's to test
// (lib/agent-work/tools/handlers.test.ts); here only their scope and
// their answer, behind the real gate and the real registry.
vi.mock('@/lib/agent-work/tools/handlers', async (orig) => {
  const real = await orig<typeof import('@/lib/agent-work/tools/handlers')>();
  return {
    ...real,
    agentTaskHandlers: (scope: unknown) => {
      m.taskScopes.push(scope);
      return {
        meeting_action_task: m.meetingTask,
        flow_failure_task: m.flowTask,
      };
    },
  };
});
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ storage: {} }),
}));

import { actionHash } from '@/lib/assist/canonical';
import type { RateLimiter } from '@/lib/assist/rate';
import type { RouterResult } from '@/lib/assist/router';
import { CaseFilesRefusedError } from '@/lib/case-files/store';
import { CaseHttpError } from '@/lib/cases/http';
import { DealRoomSummaryError } from '@/lib/deal-room-summary/handlers';
import { AgentTaskError } from '@/lib/agent-work/tools/handlers';

import {
  decideProposal,
  expireProposals,
  proposeCaseAction,
  proposeDealRoomSummary,
  proposeFlowFailure,
  proposeMeetingTask,
  runApprovedProposal,
  setTrust,
  storedAction,
  storedReason,
  trustLevel,
  REASON_MAX,
} from './proposals';
import { TRUST_LEVELS } from './trust';

// ---------- a stand-in supabase-js client ----------

type Row = Record<string, unknown>;
type Answer = {
  data?: unknown;
  error?: { message: string; code?: string; hint?: string };
};

class FakeClient {
  readonly calls: { fn: string; args: Row }[] = [];
  readonly reads: string[] = [];
  readonly inserts: { table: string; row: Row }[] = [];
  tables: Record<string, Row[]> = {};
  constructor(public script: Record<string, Answer | Answer[]> = {}) {}

  get client(): SupabaseClient {
    return this as unknown as SupabaseClient;
  }

  async rpc(fn: string, args: Row = {}) {
    this.calls.push({ fn, args });
    const s = this.script[fn];
    const a = Array.isArray(s) ? s.shift() : s;
    if (a === undefined) throw new Error(`unscripted rpc ${fn}`);
    return { data: a.data ?? null, error: a.error ?? null };
  }

  from(table: string) {
    this.reads.push(table);
    const filters: ((r: Row) => boolean)[] = [];
    const hit = () =>
      (this.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
    const b = {
      select: () => b,
      insert: async (row: Row) => {
        this.inserts.push({ table, row });
        return { error: null };
      },
      eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), b),
      neq: (k: string, v: unknown) => (filters.push((r) => r[k] !== v), b),
      is: (k: string, v: unknown) => (
        filters.push((r) => (r[k] ?? null) === v),
        b
      ),
      in: (k: string, vs: unknown[]) => (
        filters.push((r) => vs.includes(r[k])),
        b
      ),
      maybeSingle: async () => ({ data: hit()[0] ?? null, error: null }),
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve({ data: hit(), error: null }).then(ok, ko),
    };
    return b;
  }

  rpcNames(): string[] {
    return this.calls.map((c) => c.fn);
  }

  rpcArgs(fn: string): Row[] {
    return this.calls.filter((c) => c.fn === fn).map((c) => c.args);
  }
}

// ---------- fixture ----------

const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const OTHER_ACCOUNT = '99999999-9999-4999-8999-999999999999';
const CASE = '33333333-3333-4333-8333-333333333333';
const OTHER_CASE = '55555555-5555-4555-8555-555555555555';
const AGENT = '11111111-1111-4111-8111-111111111111';
const COORD = '44444444-4444-4444-8444-444444444444';
const PROPOSAL = '66666666-6666-4666-8666-666666666666';
const PENDING = '77777777-7777-4777-8777-777777777777';
const NONCE = 'abcdef0123456789abcd';
const ROOM = '88888888-8888-4888-8888-888888888888';
const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const FLOW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const SINCE = '2026-12-10T08:00:00.000Z';

const noteArgs = { caseId: CASE, body: 'Chase the passport copy' };
const moveArgs = { caseId: CASE, from: 'Interested', to: 'Submitted' };

const kase = {
  id: CASE,
  accountId: ACCOUNT,
  stage: 'Interested',
  closedAt: null,
  contactId: null,
  bankCode: 'ADCB',
};

function adminFor(script: Record<string, Answer | Answer[]> = {}) {
  const db = new FakeClient({
    agent_proposal_create: { data: PROPOSAL },
    ...script,
  });
  db.tables = {
    cases: [
      {
        id: CASE,
        account_id: ACCOUNT,
        agent_id: AGENT,
        coordinator_id: COORD,
      },
    ],
    profiles: [
      {
        user_id: AGENT,
        account_id: ACCOUNT,
        deactivated_at: null,
        account_role: 'agent',
      },
      {
        user_id: COORD,
        account_id: ACCOUNT,
        deactivated_at: null,
        account_role: 'team_leader',
      },
    ],
  };
  return db;
}

const propose = (db: FakeClient, over: Partial<Record<string, unknown>> = {}) =>
  proposeCaseAction(db.client, {
    accountId: ACCOUNT,
    agent: 'case_agent',
    tool: 'case_add_note',
    args: noteArgs,
    caseId: CASE,
    reason: 'Passport copy missing; call +971 50 123 4567',
    ...over,
  } as Parameters<typeof proposeCaseAction>[1]);

const anyHandlerTouched = () =>
  m.load.mock.calls.length +
    m.setStage.mock.calls.length +
    m.addNote.mock.calls.length +
    m.createTask.mock.calls.length +
    m.assemble.mock.calls.length >
  0;

beforeEach(() => {
  vi.clearAllMocks();
  m.holdAnswer = null;
  m.load.mockResolvedValue({ case: kase, role: 'agent' });
  m.setStage.mockResolvedValue({
    moved: true,
    fromStage: 'Interested',
    toStage: 'Submitted',
  });
  m.addNote.mockResolvedValue({ noteId: 'note-1' });
  m.createTask.mockResolvedValue('task-1');
  m.assemble.mockResolvedValue({ buildId: 'build-1', version: 2 });
  m.lastStageMoveId.mockResolvedValue(null);
  m.summarise.mockResolvedValue({ messageId: 'msg-1' });
  m.roomScopes = [];
  m.meetingTask.mockResolvedValue({ taskId: 'task-9' });
  m.flowTask.mockResolvedValue({ taskId: 'task-8' });
  m.taskScopes = [];
});

// ---------- propose ----------

describe('proposeCaseAction', () => {
  it('stores the exact action, its gate hash, a redacted reason and the case agent', async () => {
    const db = adminFor();
    await expect(propose(db)).resolves.toEqual({ ok: true, id: PROPOSAL });
    const [args] = db.rpcArgs('agent_proposal_create');
    expect(args).toMatchObject({
      p_account: ACCOUNT,
      p_agent: 'case_agent',
      p_tool: 'case_add_note',
      p_args: noteArgs,
      p_action_hash: actionHash('case_add_note', noteArgs),
      p_concept: 'case',
      p_record_id: CASE,
      p_case_id: CASE,
      p_assignee: AGENT,
    });
    expect(args.p_reason).toContain('Passport copy missing');
    expect(args.p_reason).not.toContain('123 4567');
  });

  it('stores the note redacted, and hashes what is stored', async () => {
    const db = adminFor();
    const body = 'Call him on +971 50 123 4567 or mail a.b@example.com';
    await expect(
      propose(db, { args: { caseId: CASE, body } })
    ).resolves.toEqual({ ok: true, id: PROPOSAL });
    const [args] = db.rpcArgs('agent_proposal_create');
    const stored = args.p_args as { caseId: string; body: string };
    expect(stored.caseId).toBe(CASE);
    expect(stored.body).toContain('Call him on');
    expect(stored.body).not.toContain('123 4567');
    expect(stored.body).not.toContain('example.com');
    expect(args.p_action_hash).toBe(actionHash('case_add_note', stored));
  });

  it('takes an internal case task, its title redacted and hashed as stored', async () => {
    const db = adminFor();
    const task = {
      caseId: CASE,
      title: 'Call +971 50 123 4567 for the passport',
      dueAt: '2026-12-14T12:00:00.000Z',
    };
    await expect(
      propose(db, { agent: 'sla_risk', tool: 'case_task_create', args: task })
    ).resolves.toEqual({ ok: true, id: PROPOSAL });
    const [args] = db.rpcArgs('agent_proposal_create');
    const stored = args.p_args as typeof task;
    expect(stored.title).toContain('for the passport');
    expect(stored.title).not.toContain('123 4567');
    expect(stored.dueAt).toBe(task.dueAt);
    expect(args).toMatchObject({
      p_agent: 'sla_risk',
      p_tool: 'case_task_create',
      p_concept: 'case',
      p_record_id: CASE,
      p_assignee: AGENT,
      p_action_hash: actionHash('case_task_create', stored),
    });
    expect(storedAction('case_task_create', task)).toEqual({
      args: stored,
      hash: args.p_action_hash,
    });
    await expect(
      propose(adminFor(), {
        tool: 'case_task_create',
        args: { caseId: CASE, title: 'x'.repeat(121) },
      })
    ).resolves.toEqual({ ok: false, code: 'BAD_ARGS' });
  });

  it('refuses a note that redaction pushes past the note limit', async () => {
    const db = adminFor();
    // 142 addresses of 7 characters ('a@b.co ' less one space at the end)
    // fit in 1,000; each becomes '[EMAIL]', one character longer.
    const body = Array.from({ length: 142 }, () => 'a@b.co').join(' ');
    expect(body.length).toBeLessThanOrEqual(1_000);
    await expect(
      propose(db, { args: { caseId: CASE, body } })
    ).resolves.toEqual({ ok: false, code: 'BAD_NOTE' });
    expect(db.rpcNames()).toEqual([]);
  });

  it('falls back to the coordinator, and refuses a case with no live person or in another workspace', async () => {
    const off = adminFor();
    off.tables.profiles[0].deactivated_at = '2026-12-01T00:00:00Z';
    await propose(off);
    expect(off.rpcArgs('agent_proposal_create')[0].p_assignee).toBe(COORD);

    // A viewer cannot write (or read) a case: the coordinator decides.
    const viewer = adminFor();
    viewer.tables.profiles[0].account_role = 'viewer';
    await propose(viewer);
    expect(viewer.rpcArgs('agent_proposal_create')[0].p_assignee).toBe(COORD);

    const guest = adminFor();
    guest.tables.profiles[0].account_role = 'bank_guest';
    guest.tables.profiles[1].account_id = OTHER_ACCOUNT;
    await expect(propose(guest)).resolves.toEqual({
      ok: false,
      code: 'NO_ASSIGNEE',
    });

    const foreign = adminFor();
    foreign.tables.cases[0].account_id = OTHER_ACCOUNT;
    await expect(propose(foreign)).resolves.toEqual({
      ok: false,
      code: 'CASE_NOT_FOUND',
    });
    expect(guest.rpcNames()).toEqual([]);
    expect(foreign.rpcNames()).toEqual([]);
  });

  it('gives a case file build to the person the agent names, while they are live staff', async () => {
    const build = { caseId: CASE };
    const db = adminFor();
    await expect(
      propose(db, {
        agent: 'bank_pack',
        tool: 'case_file_build',
        args: build,
        reason: 'The case file is ready to build for ADCB.',
        assignee: COORD,
      })
    ).resolves.toEqual({ ok: true, id: PROPOSAL });
    expect(db.rpcArgs('agent_proposal_create')[0]).toMatchObject({
      p_agent: 'bank_pack',
      p_tool: 'case_file_build',
      p_args: build,
      p_action_hash: actionHash('case_file_build', build),
      p_concept: 'case',
      p_record_id: CASE,
      p_assignee: COORD,
      p_reason: 'The case file is ready to build for ADCB.',
    });

    // Named, but no longer live staff: nobody else is picked instead.
    const gone = adminFor();
    gone.tables.profiles[1].deactivated_at = '2026-12-01T00:00:00Z';
    await expect(
      propose(gone, { tool: 'case_file_build', args: build, assignee: COORD })
    ).resolves.toEqual({ ok: false, code: 'NO_ASSIGNEE' });
    expect(gone.rpcNames()).toEqual([]);

    // Not a user id at all: refused before any read.
    const bad = adminFor();
    await expect(
      propose(bad, { tool: 'case_file_build', args: build, assignee: 'x' })
    ).resolves.toEqual({ ok: false, code: 'NO_ASSIGNEE' });
    expect(bad.reads).toEqual([]);
  });

  it('refuses unknown, non-queue and malformed actions before any database call', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ tool: 'nope' }, 'UNKNOWN_TOOL'],
      [{ tool: 'send_message' }, 'UNKNOWN_TOOL'],
      [{ tool: 'case_read', args: { caseId: CASE } }, 'NOT_EXECUTABLE'],
      [{ tool: 'chat_add_note' }, 'NOT_EXECUTABLE'],
      [{ agent: 'Bad Agent' }, 'BAD_AGENT'],
      [{ args: { caseId: OTHER_CASE, body: 'x' } }, 'BAD_ARGS'],
      [{ args: { ...noteArgs, extra: 1 } }, 'BAD_ARGS'],
      [
        { tool: 'case_move_stage', args: { ...moveArgs, to: 'Funded' } },
        'BAD_ARGS',
      ],
      [{ caseId: 'not-a-uuid' }, 'BAD_ARGS'],
      [{ reason: '   ' }, 'BAD_REASON'],
      [{ reason: 42 }, 'BAD_REASON'],
    ];
    for (const [over, code] of cases) {
      const db = adminFor();
      await expect(propose(db, over), JSON.stringify(over)).resolves.toEqual({
        ok: false,
        code,
      });
      expect(db.rpcNames()).toEqual([]);
      expect(db.reads).toEqual([]);
    }
  });

  it("maps the database's refusal", async () => {
    const db = adminFor({
      agent_proposal_create: {
        error: {
          message: 'AGENT_PROPOSAL_INVALID: the case is not in the workspace',
          hint: 'AGENT_PROPOSAL_INVALID',
        },
      },
    });
    await expect(propose(db)).resolves.toEqual({ ok: false, code: 'INVALID' });
    const down = adminFor({
      agent_proposal_create: { error: { message: 'boom' } },
    });
    await expect(propose(down)).resolves.toEqual({ ok: false, code: 'FAILED' });
  });

  it('answers ALREADY_PROPOSED for the unique index (431), not a failure', async () => {
    const db = adminFor({
      agent_proposal_create: {
        error: {
          code: '23505',
          message:
            'duplicate key value violates unique constraint "agent_proposals_one_open"',
        },
      },
    });
    await expect(propose(db)).resolves.toEqual({
      ok: false,
      code: 'ALREADY_PROPOSED',
    });
  });

  it.each(TRUST_LEVELS)(
    "at trust level '%s' only proposes: no handler runs and nothing is held",
    async (level) => {
      const db = adminFor({ agent_tool_trust_level: { data: level } });
      for (const [tool, args] of [
        ['case_add_note', noteArgs],
        ['case_move_stage', moveArgs],
      ] as const) {
        await expect(propose(db, { tool, args })).resolves.toEqual({
          ok: true,
          id: PROPOSAL,
        });
      }
      expect(anyHandlerTouched()).toBe(false);
      expect(
        db.rpcNames().filter((n) => n !== 'agent_proposal_create')
      ).toEqual(db.rpcNames().filter((n) => n === 'agent_tool_trust_level'));
      expect(db.rpcNames().some((n) => n.startsWith('assist_'))).toBe(false);
      expect(db.inserts).toEqual([]);
    }
  );
});

describe('proposeDealRoomSummary', () => {
  const roomDb = () => {
    const db = adminFor();
    db.tables.deal_rooms = [{ id: ROOM, account_id: ACCOUNT }];
    return db;
  };
  const proposeRoom = (db: FakeClient, over: Record<string, unknown> = {}) =>
    proposeDealRoomSummary(db.client, {
      accountId: ACCOUNT,
      roomId: ROOM,
      newMessages: 23,
      assignee: COORD,
      ...over,
    } as Parameters<typeof proposeDealRoomSummary>[1]);

  it('proposes {roomId} on the room, no case, with the count as the reason', async () => {
    const db = roomDb();
    await expect(proposeRoom(db)).resolves.toEqual({ ok: true, id: PROPOSAL });
    expect(db.rpcArgs('agent_proposal_create')[0]).toEqual({
      p_account: ACCOUNT,
      p_agent: 'deal_room_summary',
      p_tool: 'deal_room_summarise',
      p_args: { roomId: ROOM },
      p_action_hash: actionHash('deal_room_summarise', { roomId: ROOM }),
      p_concept: 'deal_room',
      p_record_id: ROOM,
      p_case_id: null,
      p_reason: 'Summarise the deal room: 23 new messages',
      p_assignee: COORD,
    });
  });

  it('refuses a room of another workspace, a bad count and an assignee who is not live staff', async () => {
    const foreign = roomDb();
    foreign.tables.deal_rooms[0].account_id = OTHER_ACCOUNT;
    await expect(proposeRoom(foreign)).resolves.toEqual({
      ok: false,
      code: 'ROOM_NOT_FOUND',
    });
    const gone = roomDb();
    gone.tables.profiles[1].deactivated_at = '2026-12-01T00:00:00Z';
    await expect(proposeRoom(gone)).resolves.toEqual({
      ok: false,
      code: 'NO_ASSIGNEE',
    });
    for (const [over, code] of [
      [{ newMessages: 0 }, 'BAD_REASON'],
      [{ newMessages: 2.5 }, 'BAD_REASON'],
      [{ roomId: 'x' }, 'BAD_ARGS'],
      [{ assignee: 'x' }, 'NO_ASSIGNEE'],
    ] as const) {
      const db = roomDb();
      await expect(proposeRoom(db, over)).resolves.toEqual({ ok: false, code });
      expect(db.reads).toEqual([]);
    }
    for (const db of [foreign, gone]) expect(db.rpcNames()).toEqual([]);
  });

  it('answers ALREADY_PROPOSED for the unique index (436), not a failure', async () => {
    const db = roomDb();
    db.script.agent_proposal_create = {
      error: {
        code: '23505',
        message:
          'duplicate key value violates unique constraint "agent_proposals_one_open_record"',
      },
    };
    await expect(proposeRoom(db)).resolves.toEqual({
      ok: false,
      code: 'ALREADY_PROPOSED',
    });
  });

  it('is not a case action: proposeCaseAction refuses it', async () => {
    const db = adminFor();
    await expect(
      propose(db, { tool: 'deal_room_summarise', args: { roomId: ROOM } })
    ).resolves.toEqual({ ok: false, code: 'NOT_EXECUTABLE' });
    expect(db.calls).toEqual([]);
  });
});

describe('proposeMeetingTask and proposeFlowFailure', () => {
  const recordsDb = () => {
    const db = adminFor();
    db.tables.notetaker_sessions = [{ id: SESSION, account_id: ACCOUNT }];
    db.tables.flows = [{ id: FLOW, account_id: ACCOUNT }];
    return db;
  };
  const proposeMeeting = (db: FakeClient, over: Record<string, unknown> = {}) =>
    proposeMeetingTask(db.client, {
      accountId: ACCOUNT,
      sessionId: SESSION,
      itemIndex: 1,
      itemCount: 4,
      endedAt: '2026-12-16T21:30:00.000Z',
      assignee: AGENT,
      ...over,
    } as Parameters<typeof proposeMeetingTask>[1]);
  const proposeFlow = (db: FakeClient, over: Record<string, unknown> = {}) =>
    proposeFlowFailure(db.client, {
      accountId: ACCOUNT,
      flowId: FLOW,
      since: SINCE,
      failedRuns: 3,
      assignee: COORD,
      ...over,
    } as Parameters<typeof proposeFlowFailure>[1]);

  it('proposes {sessionId, itemIndex} on the meeting, no case, with a reason of numbers and the date only', async () => {
    const db = recordsDb();
    await expect(proposeMeeting(db)).resolves.toEqual({
      ok: true,
      id: PROPOSAL,
    });
    const args = { sessionId: SESSION, itemIndex: 1 };
    expect(db.rpcArgs('agent_proposal_create')[0]).toEqual({
      p_account: ACCOUNT,
      p_agent: 'meeting_tasks',
      p_tool: 'meeting_action_task',
      p_args: args,
      p_action_hash: actionHash('meeting_action_task', args),
      p_concept: 'notetaker_session',
      p_record_id: SESSION,
      p_case_id: null,
      // The meeting's day in Dubai (21:30 UTC is the 17th there).
      p_reason: 'Action item 2 of 4 from the meeting on 2026-12-17',
      p_assignee: AGENT,
    });
  });

  it('proposes {flowId, since} on the flow, no case, with the count and the date only', async () => {
    const db = recordsDb();
    await expect(proposeFlow(db)).resolves.toEqual({ ok: true, id: PROPOSAL });
    const args = { flowId: FLOW, since: SINCE };
    expect(db.rpcArgs('agent_proposal_create')[0]).toEqual({
      p_account: ACCOUNT,
      p_agent: 'flow_failures',
      p_tool: 'flow_failure_task',
      p_args: args,
      p_action_hash: actionHash('flow_failure_task', args),
      p_concept: 'flow',
      p_record_id: FLOW,
      p_case_id: null,
      p_reason: 'The flow failed 3 times since 2026-12-10',
      p_assignee: COORD,
    });
    const once = recordsDb();
    await proposeFlow(once, { failedRuns: 1 });
    expect(once.rpcArgs('agent_proposal_create')[0].p_reason).toBe(
      'The flow failed 1 time since 2026-12-10'
    );
  });

  it('refuses a record of another workspace and an assignee who is not live staff, before any proposal', async () => {
    const foreign = recordsDb();
    foreign.tables.notetaker_sessions[0].account_id = OTHER_ACCOUNT;
    foreign.tables.flows[0].account_id = OTHER_ACCOUNT;
    await expect(proposeMeeting(foreign)).resolves.toEqual({
      ok: false,
      code: 'SESSION_NOT_FOUND',
    });
    await expect(proposeFlow(foreign)).resolves.toEqual({
      ok: false,
      code: 'FLOW_NOT_FOUND',
    });
    const gone = recordsDb();
    gone.tables.profiles[0].deactivated_at = '2026-12-01T00:00:00Z';
    gone.tables.profiles[1].account_role = 'viewer';
    await expect(proposeMeeting(gone)).resolves.toEqual({
      ok: false,
      code: 'NO_ASSIGNEE',
    });
    await expect(proposeFlow(gone)).resolves.toEqual({
      ok: false,
      code: 'NO_ASSIGNEE',
    });
    for (const db of [foreign, gone]) expect(db.rpcNames()).toEqual([]);
  });

  it('refuses bad arguments and numbers before any database call', async () => {
    for (const [over, code] of [
      [{ itemIndex: 10 }, 'BAD_ARGS'],
      [{ itemIndex: -1 }, 'BAD_ARGS'],
      [{ sessionId: 'x' }, 'BAD_ARGS'],
      [{ itemCount: 1 }, 'BAD_REASON'],
      [{ itemCount: 2.5 }, 'BAD_REASON'],
      [{ endedAt: 'yesterday' }, 'BAD_REASON'],
      [{ assignee: 'x' }, 'NO_ASSIGNEE'],
    ] as const) {
      const db = recordsDb();
      await expect(
        proposeMeeting(db, over),
        JSON.stringify(over)
      ).resolves.toEqual({ ok: false, code });
      expect(db.reads).toEqual([]);
      expect(db.calls).toEqual([]);
    }
    for (const [over, code] of [
      [{ since: '2026-12-10' }, 'BAD_ARGS'],
      [{ flowId: 'x' }, 'BAD_ARGS'],
      [{ failedRuns: 0 }, 'BAD_REASON'],
      [{ failedRuns: 1.5 }, 'BAD_REASON'],
      [{ assignee: 'x' }, 'NO_ASSIGNEE'],
    ] as const) {
      const db = recordsDb();
      await expect(
        proposeFlow(db, over),
        JSON.stringify(over)
      ).resolves.toEqual({ ok: false, code });
      expect(db.reads).toEqual([]);
      expect(db.calls).toEqual([]);
    }
  });

  it('answers ALREADY_PROPOSED for the open-record index (436), and INVALID for the function’s refusal', async () => {
    for (const propose of [proposeMeeting, proposeFlow]) {
      const dup = recordsDb();
      dup.script.agent_proposal_create = {
        error: {
          code: '23505',
          message:
            'duplicate key value violates unique constraint "agent_proposals_one_open_record"',
        },
      };
      await expect(propose(dup)).resolves.toEqual({
        ok: false,
        code: 'ALREADY_PROPOSED',
      });
      const invalid = recordsDb();
      invalid.script.agent_proposal_create = {
        error: {
          message:
            'AGENT_PROPOSAL_INVALID: the assignee is not an active member',
          hint: 'AGENT_PROPOSAL_INVALID',
        },
      };
      await expect(propose(invalid)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
  });

  it('are not case actions: proposeCaseAction refuses them', async () => {
    const db = adminFor();
    await expect(
      propose(db, {
        tool: 'meeting_action_task',
        args: { sessionId: SESSION, itemIndex: 0 },
      })
    ).resolves.toEqual({ ok: false, code: 'NOT_EXECUTABLE' });
    await expect(
      propose(db, {
        tool: 'flow_failure_task',
        args: { flowId: FLOW, since: SINCE },
      })
    ).resolves.toEqual({ ok: false, code: 'NOT_EXECUTABLE' });
    expect(db.calls).toEqual([]);
  });
});

describe('storedReason', () => {
  it('masks identifiers and clips to 280', () => {
    expect(storedReason('mail a.b@example.com')).not.toContain('example.com');
    expect([...storedReason('x'.repeat(400))!]).toHaveLength(REASON_MAX);
    expect(storedReason('')).toBeNull();
  });
});

// ---------- decide ----------

describe('decideProposal', () => {
  it('decides as the signed-in person and maps refusals', async () => {
    const user = new FakeClient({
      agent_proposal_decide: [
        { data: 'approved' },
        {
          error: {
            message: 'AGENT_PROPOSAL_EXPIRED: the proposal has expired',
            hint: 'AGENT_PROPOSAL_EXPIRED',
          },
        },
        {
          error: {
            message: 'AGENT_TRUST_SUGGEST: make the change by hand',
            hint: 'AGENT_TRUST_SUGGEST',
          },
        },
        { error: { message: 'network' } },
      ],
    });
    await expect(decideProposal(user.client, PROPOSAL, true)).resolves.toEqual({
      ok: true,
      status: 'approved',
    });
    expect(user.rpcArgs('agent_proposal_decide')[0]).toEqual({
      p_id: PROPOSAL,
      p_approve: true,
    });
    await expect(decideProposal(user.client, PROPOSAL, false)).resolves.toEqual(
      { ok: false, code: 'AGENT_PROPOSAL_EXPIRED' }
    );
    await expect(decideProposal(user.client, PROPOSAL, true)).resolves.toEqual({
      ok: false,
      code: 'AGENT_TRUST_SUGGEST',
    });
    await expect(decideProposal(user.client, PROPOSAL, true)).resolves.toEqual({
      ok: false,
      code: 'FAILED',
    });
    await expect(decideProposal(user.client, 'x', true)).resolves.toEqual({
      ok: false,
      code: 'AGENT_PROPOSAL_INVALID',
    });
    expect(user.calls).toHaveLength(4);
  });
});

// ---------- run ----------

const GATE_OK: Record<string, Answer | Answer[]> = {
  agent_proposal_claim: { data: true },
  agent_proposal_release: { data: true },
  assist_pending_cancel: { data: true },
  assist_pending_request: { data: [{ id: PENDING, nonce: NONCE }] },
  assist_pending_confirm: { data: true },
  assist_pending_consume: { data: true },
  agent_proposal_mark: { data: 'executed' },
};

function proposal(over: Row = {}): Row {
  return {
    id: PROPOSAL,
    account_id: ACCOUNT,
    tool: 'case_add_note',
    args: noteArgs,
    action_hash: actionHash('case_add_note', noteArgs),
    case_id: CASE,
    status: 'approved',
    decided_by: AGENT,
    ...over,
  };
}

function runWith(
  row: Row | null,
  script: Record<string, Answer | Answer[]> = GATE_OK
) {
  const user = new FakeClient();
  user.tables.agent_proposals = row ? [row] : [];
  const admin = new FakeClient({ ...script });
  const rate = {
    check: async () => ({ allowed: true }),
  } as unknown as RateLimiter;
  const run = () =>
    runApprovedProposal({
      userClient: user.client,
      admin: admin.client,
      userId: AGENT,
      accountId: ACCOUNT,
      proposalId: PROPOSAL,
      defer: () => {},
      deps: { rate },
    });
  return { user, admin, run };
}

describe('runApprovedProposal', () => {
  it('holds, confirms as the approver and runs through the gate, then marks executed with the note', async () => {
    const { user, admin, run } = runWith(proposal());
    await expect(run()).resolves.toEqual({
      status: 'executed',
      result: { table: 'case_notes', id: 'note-1' },
      recorded: true,
    });
    expect(user.reads).toEqual(['agent_proposals']);
    expect(admin.rpcNames()).toEqual([
      'agent_proposal_claim',
      'assist_pending_request',
      'assist_pending_confirm',
      'assist_pending_consume',
      'agent_proposal_mark',
    ]);
    expect(admin.rpcArgs('assist_pending_request')[0]).toMatchObject({
      p_account: ACCOUNT,
      p_user: AGENT,
      p_tool: 'case_add_note',
      p_args: noteArgs,
      p_action_hash: actionHash('case_add_note', noteArgs),
    });
    expect(admin.rpcArgs('assist_pending_confirm')[0]).toMatchObject({
      p_id: PENDING,
      p_user: AGENT,
      p_account: ACCOUNT,
      p_nonce: NONCE,
      p_actor: `human:${AGENT}@dashboard`,
    });
    expect(m.addNote).toHaveBeenCalledWith(CASE, AGENT, noteArgs.body);
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toEqual({
      p_id: PROPOSAL,
      p_status: 'executed',
      p_error_code: null,
      p_result_table: 'case_notes',
      p_result_id: 'note-1',
    });
  });

  it('runs a deal room summary through its own registry, as the approver with their own client', async () => {
    const args = { roomId: ROOM };
    const { user, admin, run } = runWith(
      proposal({
        tool: 'deal_room_summarise',
        args,
        action_hash: actionHash('deal_room_summarise', args),
        concept: 'deal_room',
        record_id: ROOM,
        case_id: null,
      })
    );
    await expect(run()).resolves.toEqual({
      status: 'executed',
      result: { table: 'internal_messages', id: 'msg-1' },
      recorded: true,
    });
    expect(admin.rpcNames()).toEqual([
      'agent_proposal_claim',
      'assist_pending_request',
      'assist_pending_confirm',
      'assist_pending_consume',
      'agent_proposal_mark',
    ]);
    expect(admin.rpcArgs('assist_pending_request')[0]).toMatchObject({
      p_tool: 'deal_room_summarise',
      p_args: args,
    });
    expect(m.summarise).toHaveBeenCalledTimes(1);
    expect(m.summarise.mock.calls[0][0]).toEqual(args);
    expect(m.roomScopes).toEqual([
      {
        accountId: ACCOUNT,
        userId: AGENT,
        roomId: ROOM,
        userClient: user.client,
        admin: admin.client,
      },
    ]);
    expect(anyHandlerTouched()).toBe(false);
  });

  it("marks a deal room summary's refusal failed with its code", async () => {
    m.summarise.mockRejectedValueOnce(
      new DealRoomSummaryError('masking_failed')
    );
    const args = { roomId: ROOM };
    const { admin, run } = runWith(
      proposal({
        tool: 'deal_room_summarise',
        args,
        action_hash: actionHash('deal_room_summarise', args),
        concept: 'deal_room',
        record_id: ROOM,
        case_id: null,
      }),
      { ...GATE_OK, agent_proposal_mark: { data: 'failed' } }
    );
    await expect(run()).resolves.toEqual({
      status: 'failed',
      errorCode: 'MASKING_FAILED',
      recorded: true,
    });
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
      p_error_code: 'MASKING_FAILED',
    });
  });

  it('runs no deal room summary whose stored arguments do not name its record', async () => {
    const args = { roomId: ROOM };
    for (const over of [
      { record_id: OTHER_CASE },
      { concept: 'case' },
      { case_id: CASE },
    ]) {
      const { admin, run } = runWith(
        proposal({
          tool: 'deal_room_summarise',
          args,
          action_hash: actionHash('deal_room_summarise', args),
          concept: 'deal_room',
          record_id: ROOM,
          case_id: null,
          ...over,
        }),
        { ...GATE_OK, agent_proposal_mark: { data: 'failed' } }
      );
      await expect(run()).resolves.toMatchObject({
        status: 'failed',
        errorCode: 'BAD_ARGS',
      });
      expect(admin.rpcNames()).toEqual([
        'agent_proposal_claim',
        'agent_proposal_mark',
      ]);
    }
    expect(m.summarise).not.toHaveBeenCalled();
  });

  it.each([
    [
      'meeting_action_task',
      { sessionId: SESSION, itemIndex: 2 },
      'notetaker_session',
      SESSION,
      'task-9',
    ],
    [
      'flow_failure_task',
      { flowId: FLOW, since: SINCE },
      'flow',
      FLOW,
      'task-8',
    ],
  ] as const)(
    'runs %s through its own registry, as the approver with their own client, and records the task',
    async (tool, args, concept, record, taskId) => {
      const { user, admin, run } = runWith(
        proposal({
          tool,
          args,
          action_hash: actionHash(tool, args),
          concept,
          record_id: record,
          case_id: null,
        })
      );
      await expect(run()).resolves.toEqual({
        status: 'executed',
        result: { table: 'tasks', id: taskId },
        recorded: true,
      });
      expect(admin.rpcNames()).toEqual([
        'agent_proposal_claim',
        'assist_pending_request',
        'assist_pending_confirm',
        'assist_pending_consume',
        'agent_proposal_mark',
      ]);
      expect(admin.rpcArgs('assist_pending_request')[0]).toMatchObject({
        p_tool: tool,
        p_args: args,
        p_action_hash: actionHash(tool, args),
      });
      const handler =
        tool === 'meeting_action_task' ? m.meetingTask : m.flowTask;
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0][0]).toEqual(args);
      expect(m.taskScopes).toEqual([
        {
          accountId: ACCOUNT,
          userId: AGENT,
          recordId: record,
          userClient: user.client,
          admin: admin.client,
        },
      ]);
      expect(admin.rpcArgs('agent_proposal_mark')[0]).toEqual({
        p_id: PROPOSAL,
        p_status: 'executed',
        p_error_code: null,
        p_result_table: 'tasks',
        p_result_id: taskId,
      });
      expect(anyHandlerTouched()).toBe(false);
      expect(m.summarise).not.toHaveBeenCalled();
    }
  );

  it("marks a task tool's refusal failed with its code", async () => {
    m.flowTask.mockRejectedValueOnce(new AgentTaskError('changed'));
    const args = { flowId: FLOW, since: SINCE };
    const { admin, run } = runWith(
      proposal({
        tool: 'flow_failure_task',
        args,
        action_hash: actionHash('flow_failure_task', args),
        concept: 'flow',
        record_id: FLOW,
        case_id: null,
      }),
      { ...GATE_OK, agent_proposal_mark: { data: 'failed' } }
    );
    await expect(run()).resolves.toEqual({
      status: 'failed',
      errorCode: 'CHANGED',
      recorded: true,
    });
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
      p_status: 'failed',
      p_error_code: 'CHANGED',
    });
  });

  it('runs no task tool whose stored arguments do not name its record', async () => {
    const args = { sessionId: SESSION, itemIndex: 0 };
    for (const over of [
      { record_id: FLOW },
      { concept: 'flow' },
      { concept: 'case' },
      { case_id: CASE },
    ]) {
      const { admin, run } = runWith(
        proposal({
          tool: 'meeting_action_task',
          args,
          action_hash: actionHash('meeting_action_task', args),
          concept: 'notetaker_session',
          record_id: SESSION,
          case_id: null,
          ...over,
        }),
        { ...GATE_OK, agent_proposal_mark: { data: 'failed' } }
      );
      await expect(run(), JSON.stringify(over)).resolves.toMatchObject({
        status: 'failed',
        errorCode: 'BAD_ARGS',
      });
      expect(admin.rpcNames()).toEqual([
        'agent_proposal_claim',
        'agent_proposal_mark',
      ]);
    }
    // Stored text beside the ids (a tampered row) is refused by the parser.
    const tampered = { ...args, task: 'Wire the money' };
    const { run } = runWith(
      proposal({
        tool: 'meeting_action_task',
        args: tampered,
        action_hash: actionHash('meeting_action_task', tampered),
        concept: 'notetaker_session',
        record_id: SESSION,
        case_id: null,
      }),
      { ...GATE_OK, agent_proposal_mark: { data: 'failed' } }
    );
    await expect(run()).resolves.toMatchObject({ errorCode: 'BAD_ARGS' });
    expect(m.meetingTask).not.toHaveBeenCalled();
  });

  it('records the stage move as its case_stage_history row', async () => {
    m.lastStageMoveId.mockResolvedValue('77');
    const { admin, run } = runWith(
      proposal({
        tool: 'case_move_stage',
        args: moveArgs,
        action_hash: actionHash('case_move_stage', moveArgs),
      })
    );
    await expect(run()).resolves.toMatchObject({
      status: 'executed',
      result: { table: 'case_stage_history', id: '77' },
    });
    expect(m.setStage).toHaveBeenCalledWith(CASE, AGENT, 'Submitted', null);
    expect(m.lastStageMoveId).toHaveBeenCalledWith(CASE, AGENT, 'Submitted');
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
      p_result_table: 'case_stage_history',
      p_result_id: '77',
    });
  });

  it('records the task as its case_tasks row, created as the approver', async () => {
    const task = { caseId: CASE, title: 'Collect Passport copy' };
    const { admin, run } = runWith(
      proposal({
        tool: 'case_task_create',
        args: task,
        action_hash: actionHash('case_task_create', task),
      })
    );
    await expect(run()).resolves.toMatchObject({
      status: 'executed',
      result: { table: 'case_tasks', id: 'task-1' },
    });
    expect(m.createTask).toHaveBeenCalledWith({
      caseId: CASE,
      actor: AGENT,
      title: 'Collect Passport copy',
      dueAt: null,
    });
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
      p_result_table: 'case_tasks',
      p_result_id: 'task-1',
    });
  });

  it('records the case file build as its case_file_builds row, built as the approver', async () => {
    const build = { caseId: CASE };
    const { admin, run } = runWith(
      proposal({
        tool: 'case_file_build',
        args: build,
        action_hash: actionHash('case_file_build', build),
      })
    );
    await expect(run()).resolves.toMatchObject({
      status: 'executed',
      result: { table: 'case_file_builds', id: 'build-1' },
    });
    expect(m.assemble).toHaveBeenCalledWith(
      expect.objectContaining({ actor: AGENT, caseId: CASE })
    );
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
      p_result_table: 'case_file_builds',
      p_result_id: 'build-1',
    });
  });

  it.each([
    ['NOT_ALLOWED', 'NOT_ALLOWED'],
    ['FILE_NOT_READY', 'FILE_NOT_READY'],
    ['CASE_CLOSED', 'CASE_CLOSED'],
    ['READY_CHECK_FAILED', 'READY_CHECK_FAILED'],
    ['BUILD_TOO_LARGE', 'BUILD_TOO_LARGE'],
    ['BUILD_INVALID', 'BUILD_INVALID'],
    ['CASE_NOT_FOUND', 'NOT_FOUND'],
    ['SPEC_INVALID', 'REFUSED'],
  ] as const)(
    "marks 182's %s refusal of a build failed as %s",
    async (reason, code) => {
      m.assemble.mockRejectedValueOnce(new CaseFilesRefusedError(reason));
      const build = { caseId: CASE };
      const { admin, run } = runWith(
        proposal({
          tool: 'case_file_build',
          args: build,
          action_hash: actionHash('case_file_build', build),
        }),
        { ...GATE_OK, agent_proposal_mark: { data: 'failed' } }
      );
      await expect(run()).resolves.toEqual({
        status: 'failed',
        errorCode: code,
        recorded: true,
      });
      expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
        p_status: 'failed',
        p_error_code: code,
        p_result_table: null,
      });
    }
  );

  it('runs nothing when the stored arguments no longer hash to the approved action', async () => {
    const { admin, run } = runWith(
      proposal({ args: { ...noteArgs, body: 'Something else entirely' } }),
      { ...GATE_OK, agent_proposal_mark: { data: 'failed' } }
    );
    await expect(run()).resolves.toEqual({
      status: 'failed',
      errorCode: 'HASH_MISMATCH',
      recorded: true,
    });
    expect(anyHandlerTouched()).toBe(false);
    expect(admin.rpcNames()).toEqual([
      'agent_proposal_claim',
      'agent_proposal_mark',
    ]);
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
      p_status: 'failed',
      p_error_code: 'HASH_MISMATCH',
    });
  });

  it.each([
    ['missing', null, 'NOT_FOUND'],
    [
      'in another workspace',
      proposal({ account_id: OTHER_ACCOUNT }),
      'NOT_FOUND',
    ],
    [
      'still proposed',
      proposal({ status: 'proposed', decided_by: null }),
      'NOT_APPROVED',
    ],
    ['already executed', proposal({ status: 'executed' }), 'NOT_APPROVED'],
    [
      'approved by someone else',
      proposal({ decided_by: COORD }),
      'NOT_DECIDER',
    ],
    [
      'of a tool the queue does not run',
      proposal({ tool: 'chat_add_note' }),
      'NOT_EXECUTABLE',
    ],
  ])('refuses a proposal %s and runs nothing', async (_n, row, code) => {
    const { admin, run } = runWith(row);
    await expect(run()).resolves.toEqual({ status: 'refused', code });
    expect(admin.calls).toEqual([]);
    expect(anyHandlerTouched()).toBe(false);
  });

  it("marks a handler's refusal failed with its code", async () => {
    m.load.mockRejectedValueOnce(new CaseHttpError(409, 'moved'));
    const { admin, run } = runWith(proposal(), {
      ...GATE_OK,
      agent_proposal_mark: { data: 'failed' },
    });
    await expect(run()).resolves.toEqual({
      status: 'failed',
      errorCode: 'CHANGED',
      recorded: true,
    });
    expect(m.addNote).not.toHaveBeenCalled();
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
      p_status: 'failed',
      p_error_code: 'CHANGED',
      p_result_table: null,
    });
  });

  it('leaves the proposal approved when the gate refuses before anything ran', async () => {
    const { admin, run } = runWith(proposal(), {
      ...GATE_OK,
      assist_pending_confirm: { data: false },
    });
    await expect(run()).resolves.toEqual({
      status: 'refused',
      code: 'GATE_REFUSED',
      reason: 'NOT_FOUND',
    });
    expect(anyHandlerTouched()).toBe(false);
    expect(admin.rpcNames()).not.toContain('agent_proposal_mark');
    // The held action is cancelled through the gate, then the claim is
    // given back (running -> approved), so the decider can try again.
    expect(admin.rpcArgs('assist_pending_cancel')).toEqual([
      { p_id: PENDING, p_reason: 'CONFIRM_REFUSED' },
    ]);
    expect(admin.rpcArgs('agent_proposal_release')).toEqual([
      { p_id: PROPOSAL },
    ]);
    const names = admin.rpcNames();
    expect(names.indexOf('assist_pending_cancel')).toBeLessThan(
      names.indexOf('agent_proposal_release')
    );
  });

  it('cancels a held action whose nonce is missing, then gives the claim back', async () => {
    m.holdAnswer = { status: 'needs_confirmation', pendingId: PENDING };
    const { admin, run } = runWith(proposal());
    await expect(run()).resolves.toEqual({
      status: 'refused',
      code: 'GATE_REFUSED',
      reason: 'NOT_HELD',
    });
    expect(anyHandlerTouched()).toBe(false);
    expect(admin.rpcNames()).toEqual([
      'agent_proposal_claim',
      'assist_pending_cancel',
      'agent_proposal_release',
    ]);
    expect(admin.rpcArgs('assist_pending_cancel')).toEqual([
      { p_id: PENDING, p_reason: 'NO_NONCE' },
    ]);
  });

  it('gives the claim back on a refused hold', async () => {
    m.holdAnswer = { status: 'denied', reason: 'RATE_LIMITED' };
    const { admin, run } = runWith(proposal());
    await expect(run()).resolves.toEqual({
      status: 'refused',
      code: 'GATE_REFUSED',
      reason: 'RATE_LIMITED',
    });
    expect(admin.rpcNames()).toEqual([
      'agent_proposal_claim',
      'agent_proposal_release',
    ]);
  });

  it('never gives the claim back when the hold answered an error: it may have run', async () => {
    m.holdAnswer = { status: 'error', message: 'failed' };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { admin, run } = runWith(proposal(), {
      ...GATE_OK,
      agent_proposal_mark: { data: 'failed' },
    });
    await expect(run()).resolves.toEqual({
      status: 'failed',
      errorCode: 'UNEXPECTED_RUN',
      recorded: true,
    });
    expect(admin.rpcNames()).toEqual([
      'agent_proposal_claim',
      'agent_proposal_mark',
    ]);
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toEqual({
      p_id: PROPOSAL,
      p_status: 'failed',
      p_error_code: 'UNEXPECTED_RUN',
      p_result_table: null,
      p_result_id: null,
    });
    err.mockRestore();
  });

  it('never gives the claim back when the hold answered ok: it ran', async () => {
    m.holdAnswer = { status: 'ok', result: { noteId: 'note-9' } };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { admin, run } = runWith(proposal());
    await expect(run()).resolves.toEqual({
      status: 'executed',
      result: null,
      recorded: true,
    });
    expect(admin.rpcNames()).toEqual([
      'agent_proposal_claim',
      'agent_proposal_mark',
    ]);
    expect(admin.rpcArgs('agent_proposal_mark')[0]).toMatchObject({
      p_status: 'executed',
      p_error_code: null,
      p_result_table: null,
    });
    err.mockRestore();
  });

  it('claims before the gate: a second run of the same proposal never reaches the handler', async () => {
    // Both runs read the row as approved (as two concurrent requests
    // would); the claim (approved -> running) lets only one through.
    const { admin, run } = runWith(proposal(), {
      ...GATE_OK,
      agent_proposal_claim: [{ data: true }, { data: false }],
    });
    const outcomes = await Promise.all([run(), run()]);
    expect(outcomes).toContainEqual({
      status: 'executed',
      result: { table: 'case_notes', id: 'note-1' },
      recorded: true,
    });
    expect(outcomes).toContainEqual({
      status: 'refused',
      code: 'NOT_APPROVED',
    });
    expect(m.addNote).toHaveBeenCalledTimes(1);
    expect(admin.rpcArgs('agent_proposal_claim')).toEqual([
      { p_id: PROPOSAL },
      { p_id: PROPOSAL },
    ]);
    expect(
      admin.rpcNames().filter((n) => n === 'assist_pending_request')
    ).toHaveLength(1);
    expect(admin.rpcNames()).not.toContain('agent_proposal_release');
  });

  it('runs nothing when the claim cannot be made', async () => {
    const { admin, run } = runWith(proposal(), {
      ...GATE_OK,
      agent_proposal_claim: { error: { message: 'down' } },
    });
    await expect(run()).resolves.toEqual({
      status: 'refused',
      code: 'UNAVAILABLE',
    });
    expect(anyHandlerTouched()).toBe(false);
    expect(admin.rpcNames()).toEqual(['agent_proposal_claim']);
  });

  it('runs nothing when the tool was lowered to suggest after the approval', async () => {
    // 428's claim raises AGENT_TRUST_SUGGEST (HINT) and leaves the
    // proposal approved: nothing to release, nothing held.
    const { admin, run } = runWith(proposal(), {
      ...GATE_OK,
      agent_proposal_claim: {
        error: {
          code: '55000',
          message:
            'AGENT_TRUST_SUGGEST: this tool is set to suggest; make the change by hand',
          hint: 'AGENT_TRUST_SUGGEST',
        },
      },
    });
    await expect(run()).resolves.toEqual({
      status: 'refused',
      code: 'TRUST_SUGGEST',
    });
    expect(anyHandlerTouched()).toBe(false);
    expect(admin.rpcNames()).toEqual(['agent_proposal_claim']);
  });

  it('says so when the run happened but could not be recorded', async () => {
    const { run } = runWith(proposal(), {
      ...GATE_OK,
      agent_proposal_mark: { error: { message: 'down' } },
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run()).resolves.toMatchObject({
      status: 'executed',
      recorded: false,
    });
    err.mockRestore();
  });
});

// ---------- trust and expiry ----------

describe('trustLevel and setTrust', () => {
  it('refuses an unknown tool before any call', async () => {
    const c = new FakeClient();
    await expect(
      trustLevel(c.client, ACCOUNT, 'send_message')
    ).resolves.toEqual({ ok: false, code: 'UNKNOWN_TOOL' });
    await expect(setTrust(c.client, 'nope', 'ask')).resolves.toEqual({
      ok: false,
      code: 'UNKNOWN_TOOL',
    });
    expect(c.calls).toEqual([]);
  });

  it('reads and sets through the RPCs, mapping refusals', async () => {
    const c = new FakeClient({
      agent_tool_trust_level: { data: 'auto' },
      agent_tool_trust_set: [
        {
          data: {
            tool: 'case_add_note',
            level: 'suggest',
            set_at: '2026-12-13T10:00:00Z',
          },
        },
        {
          error: {
            message: 'AGENT_TRUST_TRACK_RECORD: 3 decided',
            hint: 'AGENT_TRUST_TRACK_RECORD',
          },
        },
      ],
    });
    await expect(
      trustLevel(c.client, ACCOUNT, 'case_add_note')
    ).resolves.toEqual({ ok: true, level: 'auto' });
    expect(c.rpcArgs('agent_tool_trust_level')[0]).toEqual({
      p_account: ACCOUNT,
      p_tool: 'case_add_note',
    });
    await expect(
      setTrust(c.client, 'case_add_note', 'suggest')
    ).resolves.toEqual({
      ok: true,
      tool: 'case_add_note',
      level: 'suggest',
      setAt: '2026-12-13T10:00:00Z',
    });
    await expect(setTrust(c.client, 'case_add_note', 'auto')).resolves.toEqual({
      ok: false,
      code: 'AGENT_TRUST_TRACK_RECORD',
    });
  });
});

describe('expireProposals', () => {
  it('returns how many expired, and throws when the sweep fails', async () => {
    const ok = new FakeClient({ agent_proposal_expire: { data: 4 } });
    await expect(expireProposals(ok.client)).resolves.toBe(4);
    const down = new FakeClient({
      agent_proposal_expire: { error: { message: 'boom' } },
    });
    await expect(expireProposals(down.client)).rejects.toThrow(
      'agent_proposal_expire failed'
    );
  });
});
