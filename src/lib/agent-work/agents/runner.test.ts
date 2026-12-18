import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  propose: vi.fn(),
  proposeRoom: vi.fn(),
  proposeMeeting: vi.fn(),
  proposeFlow: vi.fn(),
}));
vi.mock('../proposals', () => ({
  proposeCaseAction: m.propose,
  proposeDealRoomSummary: m.proposeRoom,
  proposeMeetingTask: m.proposeMeeting,
  proposeFlowFailure: m.proposeFlow,
}));

import { actionHash } from '@/lib/assist/canonical';

import { FLOW_FAILURE_MIN, SLA_RISK_SHARE, SUMMARY_MIN_MESSAGES } from './keys';
import { runCaseAgents, TRIGGER_MAX } from './runner';

// ---------- a stand-in service-role client ----------

type Row = Record<string, unknown>;

const field = (r: Row, k: string): unknown => {
  const path = /^(\w+)->>(\w+)$/.exec(k);
  if (!path) return r[k];
  const v = (r[path[1]] as Row | null | undefined)?.[path[2]];
  return v === undefined || v === null ? null : String(v);
};

class FakeDb {
  /** What the service role may read; any other table is refused, as the
   *  real one refuses case_withdrawal_requests (429). */
  tables: Record<string, Row[]> = {};
  /** What 434's case_live_withdrawals answers from (live states only). */
  withdrawals: Row[] = [];
  withdrawalsError = false;
  switches: Record<string, boolean | 'error'> = {};
  timers: Row[] = [];
  bankPack: Row[] = [];
  bankPackError = false;
  /** What 436's agent_deal_room_summary_rooms answers (every workspace). */
  rooms: Row[] = [];
  roomsError = false;
  /** What 452's agent_meeting_task_items answers (every workspace). */
  meetingItems: Row[] = [];
  meetingItemsError = false;
  /** What 452's agent_flow_failure_flows answers (every workspace). */
  failedFlows: Row[] = [];
  failedFlowsError = false;
  readonly rpcs: { fn: string; args: Row }[] = [];
  readonly reads: { table: string; filters: string[] }[] = [];
  failTable: string | null = null;
  /** Fails only the proposals read of this agent. */
  failProposalsOf: string | null = null;

  get client(): SupabaseClient {
    return this as unknown as SupabaseClient;
  }

  async rpc(fn: string, args: Row) {
    this.rpcs.push({ fn, args });
    if (fn === 'agent_enabled') {
      const s = this.switches[`${args.p_account_id}:${args.p_agent}`] ?? true;
      return s === 'error'
        ? { data: null, error: { message: 'boom' } }
        : { data: s, error: null };
    }
    if (fn === 'agent_sla_risk_timers')
      return { data: this.timers, error: null };
    if (fn === 'agent_bank_pack_cases') {
      if (this.bankPackError) throw new Error('bank pack read down');
      return { data: this.bankPack, error: null };
    }
    if (fn === 'agent_deal_room_summary_rooms') {
      if (this.roomsError) throw new Error('rooms read down');
      return { data: this.rooms, error: null };
    }
    if (fn === 'agent_meeting_task_items')
      return this.meetingItemsError
        ? { data: null, error: { message: 'meeting items down' } }
        : { data: this.meetingItems, error: null };
    if (fn === 'agent_flow_failure_flows') {
      if (this.failedFlowsError) throw new Error('failed flows read down');
      return { data: this.failedFlows, error: null };
    }
    if (fn === 'case_live_withdrawals') {
      if (this.withdrawalsError)
        return { data: null, error: { message: 'withdrawals down' } };
      const ids = args.p_case_ids as unknown[];
      return {
        data: this.withdrawals.filter((r) => ids.includes(r.case_id)),
        error: null,
      };
    }
    throw new Error(`unscripted rpc ${fn}`);
  }

  from(table: string) {
    const read = { table, filters: [] as string[] };
    this.reads.push(read);
    const preds: ((r: Row) => boolean)[] = [];
    let limit = Infinity;
    let failed = false;
    const b = {
      select: () => b,
      eq: (k: string, v: unknown) => (
        read.filters.push(`eq:${k}`),
        (failed ||=
          table === 'agent_proposals' &&
          k === 'agent' &&
          v === this.failProposalsOf),
        preds.push((r) => field(r, k) === v),
        b
      ),
      in: (k: string, vs: unknown[]) => (
        read.filters.push(`in:${k}`),
        preds.push((r) => vs.includes(field(r, k))),
        b
      ),
      gte: (k: string, v: string) => (
        read.filters.push(`gte:${k}`),
        preds.push((r) => Date.parse(String(r[k])) >= Date.parse(v)),
        b
      ),
      like: (k: string, v: string) => (
        read.filters.push(`like:${k}`),
        preds.push((r) => String(r[k]).startsWith(v.replace(/%$/, ''))),
        b
      ),
      order: () => b,
      limit: (n: number) => ((limit = n), b),
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve(
          this.failTable === table || failed
            ? { data: null, error: { message: 'read failed' } }
            : !(table in this.tables)
              ? {
                  data: null,
                  error: { message: `permission denied for table ${table}` },
                }
              : {
                  data: this.tables[table]
                    .filter((r) => preds.every((p) => p(r)))
                    .slice(0, limit),
                  error: null,
                }
        ).then(ok, ko),
    };
    return b;
  }
}

// ---------- fixtures ----------

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const K1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const K2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const KB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const NOW = new Date('2026-12-14T10:00:00.000Z');
const FOUND = '2026-12-14T08:00:00.000Z';
const SLA_TITLE = 'Act before the SLA is missed: bank response';
const SLA_DUE = '2026-12-14T12:00:00.000Z';

function world(): FakeDb {
  const db = new FakeDb();
  db.tables = {
    accounts: [{ id: A }, { id: B }],
    change_check_findings: [
      {
        id: 'f1',
        account_id: A,
        case_id: K1,
        check_key: 'case_stage_docs_missing',
        status: 'open',
        created_at: FOUND,
        evidence: {
          to_stage: 'Approved',
          doc_count: 2,
          doc_keys: ['passport', 'salary_letter'],
        },
      },
      {
        id: 'f2',
        account_id: B,
        case_id: KB,
        check_key: 'case_stage_docs_missing',
        status: 'open',
        created_at: FOUND,
        evidence: {
          to_stage: 'Approved',
          doc_count: 1,
          doc_keys: ['passport'],
        },
      },
      // Not open, and not this check: never read as a trigger.
      {
        id: 'f3',
        account_id: A,
        case_id: K2,
        check_key: 'case_stage_docs_missing',
        status: 'resolved',
        created_at: FOUND,
        evidence: {
          to_stage: 'Approved',
          doc_count: 1,
          doc_keys: ['passport'],
        },
      },
    ],
    cases: [
      {
        id: K1,
        account_id: A,
        closed_at: null,
        bank_code: 'ENBD',
        product: 'Card',
      },
      {
        id: K2,
        account_id: A,
        closed_at: null,
        bank_code: 'ENBD',
        product: 'Card',
      },
      {
        id: KB,
        account_id: B,
        closed_at: null,
        bank_code: 'ENBD',
        product: 'Card',
      },
    ],
    case_documents: [
      { account_id: A, case_id: K1, doc_key: 'passport', status: 'requested' },
      {
        account_id: A,
        case_id: K1,
        doc_key: 'salary_letter',
        status: 'rejected',
      },
      { account_id: B, case_id: KB, doc_key: 'passport', status: 'requested' },
    ],
    case_doc_requirements: [
      {
        account_id: A,
        bank_code: 'ENBD',
        product: ' card ',
        doc_key: 'passport',
        label: 'Passport copy',
      },
      {
        account_id: A,
        bank_code: 'ENBD',
        product: 'Card',
        doc_key: 'salary_letter',
        label: 'Salary letter',
      },
      {
        account_id: A,
        bank_code: 'ENBD',
        product: 'Loan',
        doc_key: 'passport',
        label: 'Wrong product',
      },
    ],
    agent_proposals: [],
    case_tasks: [],
    tasks: [],
    case_document_files: [],
  };
  db.timers = [
    {
      account_id: A,
      case_id: K2,
      timer: 'bank_response',
      started_at: '2026-12-13T12:00:00.000Z',
      due_at: SLA_DUE,
    },
  ];
  return db;
}

const proposedFor = () =>
  m.propose.mock.calls.map(([, input]) => [
    input.accountId,
    input.agent,
    input.caseId,
    input.args.title,
  ]);

beforeEach(() => {
  m.propose.mockReset().mockResolvedValue({ ok: true, id: 'p' });
  m.proposeRoom.mockReset().mockResolvedValue({ ok: true, id: 'r' });
  m.proposeMeeting.mockReset().mockResolvedValue({ ok: true, id: 'mt' });
  m.proposeFlow.mockReset().mockResolvedValue({ ok: true, id: 'ff' });
});

describe('runCaseAgents', () => {
  it('proposes for each workspace with the agent on, through proposeCaseAction', async () => {
    const db = world();
    const out = await runCaseAgents(db.client, NOW);
    expect(proposedFor()).toEqual([
      [A, 'missing_docs', K1, 'Collect Passport copy'],
      [A, 'missing_docs', K1, 'Collect Salary letter'],
      [A, 'sla_risk', K2, SLA_TITLE],
      [B, 'missing_docs', KB, 'Collect passport'],
    ]);
    expect(out).toEqual({
      workspaces: 2,
      proposed: 4,
      refused: 0,
      skipped: 0,
      failed: 0,
    });
    // The service role, the one tool, a fixed reason.
    const [client, input] = m.propose.mock.calls[2];
    expect(client).toBe(db.client);
    expect(input).toEqual({
      accountId: A,
      agent: 'sla_risk',
      tool: 'case_task_create',
      args: { caseId: K2, title: SLA_TITLE, dueAt: SLA_DUE },
      caseId: K2,
      reason: 'The bank response SLA timer has less than 25% of its time left.',
    });
    expect(db.rpcs.find((r) => r.fn === 'agent_sla_risk_timers')?.args).toEqual(
      {
        p_account_id: A,
        p_now: NOW.toISOString(),
        p_share: SLA_RISK_SHARE,
        p_limit: TRIGGER_MAX,
      }
    );
  });

  it('proposes nothing for an agent switched off in a workspace, and asks per workspace', async () => {
    const db = world();
    db.switches[`${A}:missing_docs`] = false;
    db.switches[`${B}:sla_risk`] = false; // B has no timer: never asked
    await runCaseAgents(db.client, NOW);
    expect(proposedFor()).toEqual([
      [A, 'sla_risk', K2, SLA_TITLE],
      [B, 'missing_docs', KB, 'Collect passport'],
    ]);
    expect(
      db.rpcs
        .filter((r) => r.fn === 'agent_enabled')
        .map((r) => `${r.args.p_account_id}:${r.args.p_agent}`)
    ).toEqual([
      // bank_pack is asked first, before its rows are read; the record
      // agents last, each in its own block (452's after 436's).
      `${A}:bank_pack`,
      `${A}:missing_docs`,
      `${A}:sla_risk`,
      `${A}:deal_room_summary`,
      `${A}:meeting_tasks`,
      `${A}:flow_failures`,
      `${B}:bank_pack`,
      `${B}:missing_docs`,
      `${B}:deal_room_summary`,
      `${B}:meeting_tasks`,
      `${B}:flow_failures`,
    ]);
  });

  it('proposes nothing in a workspace whose switch could not be read (fail closed)', async () => {
    const db = world();
    db.switches[`${A}:missing_docs`] = 'error';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    expect(proposedFor()).toEqual([
      [B, 'missing_docs', KB, 'Collect passport'],
    ]);
    expect(out.failed).toBe(1);
    err.mockRestore();
  });

  it('skips a case with a live withdrawal request, read for that workspace', async () => {
    const db = world();
    db.withdrawals = [
      { account_id: A, case_id: K1, state: 'awaiting_leader' },
      // Another workspace's row naming the case: never counted.
      { account_id: B, case_id: K2, state: 'feedback' },
    ];
    await runCaseAgents(db.client, NOW);
    expect(proposedFor()).toEqual([
      [A, 'sla_risk', K2, SLA_TITLE],
      [B, 'missing_docs', KB, 'Collect passport'],
    ]);
    // Asked of 434's function, once per agent and workspace; the table is
    // closed to the service role (429).
    expect(
      db.rpcs.filter((r) => r.fn === 'case_live_withdrawals').map((r) => r.args)
    ).toEqual([
      { p_account_id: A, p_case_ids: [K1] },
      { p_account_id: A, p_case_ids: [K2] },
      { p_account_id: B, p_case_ids: [KB] },
    ]);
  });

  it('proposes nothing when the live withdrawals could not be read (fail closed)', async () => {
    const db = world();
    db.withdrawalsError = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    err.mockRestore();
    expect(m.propose).not.toHaveBeenCalled();
    expect(out.failed).toBeGreaterThan(0);
  });

  it('skips a closed case', async () => {
    const db = world();
    db.tables.cases[0].closed_at = '2026-12-14T09:00:00Z';
    await runCaseAgents(db.client, NOW);
    expect(proposedFor().map((p) => p[2])).not.toContain(K1);
  });

  it('does not propose again what is still open, or was decided since the trigger', async () => {
    const db = world();
    const hash = (args: object) => actionHash('case_task_create', args);
    db.tables.agent_proposals = [
      {
        account_id: A,
        case_id: K1,
        agent: 'missing_docs',
        action_hash: hash({ caseId: K1, title: 'Collect Passport copy' }),
        status: 'proposed',
        created_at: '2026-12-01T00:00:00Z',
      },
      {
        account_id: A,
        case_id: K2,
        agent: 'sla_risk',
        action_hash: hash({ caseId: K2, title: SLA_TITLE, dueAt: SLA_DUE }),
        status: 'rejected',
        created_at: '2026-12-14T09:00:00Z',
      },
    ];
    await runCaseAgents(db.client, NOW);
    expect(proposedFor()).toEqual([
      [A, 'missing_docs', K1, 'Collect Salary letter'],
      [B, 'missing_docs', KB, 'Collect passport'],
    ]);
  });

  it("skips a key the case already has a task for: its own or the desk's", async () => {
    const db = world();
    db.tables.case_tasks = [
      {
        account_id: A,
        case_id: K1,
        title: 'Collect Salary letter',
        status: 'blocked',
      },
      // Done: does not count.
      { account_id: A, case_id: K2, title: SLA_TITLE, status: 'done' },
    ];
    db.tables.tasks = [
      {
        account_id: B,
        source: 'automation',
        status: 'open',
        source_ref: 'desk_doc:file-b:expired',
        meta: { desk_case_id: KB, desk_file_id: 'file-b' },
      },
    ];
    db.tables.case_document_files = [
      { account_id: B, id: 'file-b', case_id: KB, doc_key: 'passport' },
    ];
    await runCaseAgents(db.client, NOW);
    expect(proposedFor()).toEqual([
      [A, 'missing_docs', K1, 'Collect Passport copy'],
      [A, 'sla_risk', K2, SLA_TITLE],
    ]);
  });

  it('counts a refusal and goes on; a failed workspace never stops the next', async () => {
    const db = world();
    m.propose
      .mockResolvedValueOnce({ ok: false, code: 'NO_ASSIGNEE' })
      .mockRejectedValueOnce(new Error('db down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    expect(out).toEqual({
      workspaces: 2,
      proposed: 1,
      refused: 1,
      skipped: 0,
      failed: 1,
    });
    expect(proposedFor().at(-1)).toEqual([
      B,
      'missing_docs',
      KB,
      'Collect passport',
    ]);
    err.mockRestore();
  });

  it('never throws when the triggers cannot be read', async () => {
    const db = world();
    db.failTable = 'change_check_findings';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Each workspace's read fails on its own; none stops the other.
    await expect(runCaseAgents(db.client, NOW)).resolves.toEqual({
      workspaces: 0,
      proposed: 0,
      refused: 0,
      skipped: 0,
      failed: 2,
    });
    expect(m.propose).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('filters every workspace read by its account', async () => {
    const db = world();
    await runCaseAgents(db.client, NOW);
    for (const r of db.reads.filter((x) => !['accounts'].includes(x.table)))
      expect(r.filters, r.table).toContain('eq:account_id');
  });

  it('counts an open proposal made since the finding once, so the cap of 3 holds', async () => {
    const db = world();
    db.tables.change_check_findings[0].evidence = {
      to_stage: 'Approved',
      doc_count: 5,
      doc_keys: ['passport', 'salary_letter', 'visa', 'eid', 'statement'],
    };
    for (const doc_key of ['visa', 'eid', 'statement'])
      db.tables.case_documents.push({
        account_id: A,
        case_id: K1,
        doc_key,
        status: 'requested',
      });
    const hash = (title: string) =>
      actionHash('case_task_create', { caseId: K1, title });
    // Open AND made after the finding: both reads return them.
    db.tables.agent_proposals = [
      'Collect Passport copy',
      'Collect Salary letter',
    ].map((title, i) => ({
      id: `p${i}`,
      account_id: A,
      case_id: K1,
      agent: 'missing_docs',
      action_hash: hash(title),
      status: 'proposed',
      created_at: '2026-12-14T09:00:00Z',
    }));
    await runCaseAgents(db.client, NOW);
    expect(
      proposedFor().filter((p) => p[0] === A && p[1] === 'missing_docs')
    ).toHaveLength(1);
  });

  it('counts a duplicate (already open) proposal as skipped, not failed', async () => {
    const db = world();
    m.propose
      .mockResolvedValueOnce({ ok: false, code: 'ALREADY_PROPOSED' })
      .mockResolvedValue({ ok: true, id: 'p' });
    const out = await runCaseAgents(db.client, NOW);
    expect(out).toEqual({
      workspaces: 2,
      proposed: 3,
      refused: 0,
      skipped: 1,
      failed: 0,
    });
  });

  it("a workspace with many triggers does not use up another's budget", async () => {
    const db = world();
    // A has far more findings than one run reads, all newer than B's.
    const many = Array.from({ length: TRIGGER_MAX * 6 }, (_, i) => ({
      id: `fa${i}`,
      account_id: A,
      case_id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`,
      check_key: 'case_stage_docs_missing',
      status: 'open',
      created_at: '2026-12-14T09:30:00.000Z',
      evidence: { to_stage: 'Approved', doc_count: 1, doc_keys: ['passport'] },
    }));
    db.tables.change_check_findings = [
      ...many,
      ...db.tables.change_check_findings,
    ];
    await runCaseAgents(db.client, NOW);
    expect(proposedFor().filter((p) => p[0] === B)).toEqual([
      [B, 'missing_docs', KB, 'Collect passport'],
    ]);
  });

  it('proposes a case file build for a ready case, to the person the row names', async () => {
    const db = world();
    const LEAD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    db.bankPack = [
      {
        account_id: A,
        case_id: K2,
        bank_code: 'ENBD',
        since: '2026-12-14T07:00:00.000Z',
        assignee: LEAD,
      },
      // Nobody could build it (the SQL leaves it out; the screen too).
      {
        account_id: A,
        case_id: K1,
        bank_code: 'ENBD',
        since: '2026-12-14T07:00:00.000Z',
        assignee: null,
      },
      // B's row: the stand-in answers every workspace with every row, so
      // each run must keep only its own (A's run drops it, B's uses it).
      {
        account_id: B,
        case_id: KB,
        bank_code: 'ENBD',
        since: '2026-12-14T07:00:00.000Z',
        assignee: LEAD,
      },
    ];
    const out = await runCaseAgents(db.client, NOW);
    const builds = m.propose.mock.calls
      .map(([, input]) => input)
      .filter((i) => i.agent === 'bank_pack');
    expect(builds).toEqual([
      {
        accountId: A,
        agent: 'bank_pack',
        tool: 'case_file_build',
        args: { caseId: K2 },
        caseId: K2,
        reason: 'The case file is ready to build for ENBD.',
        assignee: LEAD,
      },
      {
        accountId: B,
        agent: 'bank_pack',
        tool: 'case_file_build',
        args: { caseId: KB },
        caseId: KB,
        reason: 'The case file is ready to build for ENBD.',
        assignee: LEAD,
      },
    ]);
    expect(out).toMatchObject({ proposed: 6, failed: 0 });
    expect(
      db.rpcs.filter((r) => r.fn === 'agent_bank_pack_cases').map((r) => r.args)
    ).toEqual([
      { p_account_id: A, p_now: NOW.toISOString(), p_limit: TRIGGER_MAX },
      { p_account_id: B, p_now: NOW.toISOString(), p_limit: TRIGGER_MAX },
    ]);
  });

  it('runs the bank pack alone in a workspace with no other trigger, and never reads its tasks', async () => {
    const db = world();
    db.tables.change_check_findings = [];
    db.timers = [];
    db.bankPack = [
      {
        account_id: A,
        case_id: K1,
        bank_code: 'ENBD',
        since: '2026-12-14T07:00:00.000Z',
        assignee: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      },
    ];
    const out = await runCaseAgents(db.client, NOW);
    expect(out).toMatchObject({ workspaces: 1, proposed: 1 });
    expect(db.reads.map((r) => r.table)).not.toContain('case_tasks');
    // Switched off: asked, and nothing proposed.
    m.propose.mockClear();
    db.switches[`${A}:bank_pack`] = false;
    await runCaseAgents(db.client, NOW);
    expect(m.propose).not.toHaveBeenCalled();
  });

  it('never reads the ready cases of a workspace whose bank pack switch is off', async () => {
    const db = world();
    db.switches[`${A}:bank_pack`] = false;
    db.switches[`${B}:bank_pack`] = false;
    await runCaseAgents(db.client, NOW);
    expect(db.rpcs.map((r) => r.fn)).not.toContain('agent_bank_pack_cases');
    // The others still ran.
    expect(m.propose).toHaveBeenCalled();
  });

  it('counts a failed bank pack read for it alone: the other agents still propose', async () => {
    const db = world();
    db.bankPackError = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    err.mockRestore();
    const agents = new Set(m.propose.mock.calls.map(([, i]) => i.agent));
    expect(agents).toEqual(new Set(['missing_docs', 'sla_risk']));
    expect(out.proposed).toBeGreaterThan(0);
    // One failure per workspace the stand-in lists, none stopping a run.
    expect(out.failed).toBe(2);
  });

  it("counts a failed read of the bank pack's plan for it alone too", async () => {
    const db = world();
    db.bankPack = [
      {
        account_id: A,
        case_id: K1,
        bank_code: 'ENBD',
        since: '2026-12-14T07:00:00.000Z',
        assignee: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      },
    ];
    // Its ready cases are read; its proposals on them are not.
    db.failProposalsOf = 'bank_pack';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    err.mockRestore();
    const inA = m.propose.mock.calls
      .map(([, i]) => i)
      .filter((i) => i.accountId === A);
    expect(new Set(inA.map((i) => i.agent))).toEqual(
      new Set(['missing_docs', 'sla_risk'])
    );
    expect(out.failed).toBe(1);
  });

  it('skips a ready case with a live withdrawal request read since the answer', async () => {
    const db = world();
    db.tables.change_check_findings = [];
    db.timers = [];
    db.bankPack = [
      {
        account_id: A,
        case_id: K1,
        bank_code: 'ENBD',
        since: '2026-12-14T07:00:00.000Z',
        assignee: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      },
    ];
    db.withdrawals = [{ account_id: A, case_id: K1, state: 'interview' }];
    await runCaseAgents(db.client, NOW);
    expect(m.propose).not.toHaveBeenCalled();
  });
});

describe('runCaseAgents: deal_room_summary (436)', () => {
  const R1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
  const RB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeeb';
  const MGR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const room = (over: Row = {}): Row => ({
    account_id: A,
    room_id: R1,
    since: '2026-12-13T08:00:00.000Z',
    new_messages: 23,
    assignee: MGR,
    ...over,
  });

  it('proposes each room through proposeDealRoomSummary, per workspace, at the one minimum', async () => {
    const db = world();
    // The stand-in answers every workspace with every row: each run must
    // keep only its own.
    db.rooms = [room(), room({ account_id: B, room_id: RB })];
    const out = await runCaseAgents(db.client, NOW);
    expect(m.proposeRoom.mock.calls).toEqual([
      [db.client, { accountId: A, roomId: R1, newMessages: 23, assignee: MGR }],
      [db.client, { accountId: B, roomId: RB, newMessages: 23, assignee: MGR }],
    ]);
    expect(
      db.rpcs
        .filter((r) => r.fn === 'agent_deal_room_summary_rooms')
        .map((r) => r.args)
    ).toEqual(
      [A, B].map((id) => ({
        p_account_id: id,
        p_now: NOW.toISOString(),
        p_min_messages: SUMMARY_MIN_MESSAGES,
        p_limit: TRIGGER_MAX,
      }))
    );
    expect(out).toEqual({
      workspaces: 2,
      proposed: 6,
      refused: 0,
      skipped: 0,
      failed: 0,
    });
    // Never handed a case agent's rows, never a case action.
    expect(
      m.propose.mock.calls.some(([, i]) => i.agent === 'deal_room_summary')
    ).toBe(false);
  });

  it('runs alone in a workspace with no case trigger, and reads no case table', async () => {
    const db = world();
    db.tables.change_check_findings = [];
    db.timers = [];
    db.rooms = [room()];
    const out = await runCaseAgents(db.client, NOW);
    expect(out).toEqual({
      workspaces: 1,
      proposed: 1,
      refused: 0,
      skipped: 0,
      failed: 0,
    });
    expect(m.propose).not.toHaveBeenCalled();
    for (const t of ['cases', 'agent_proposals', 'case_tasks'])
      expect(db.reads.map((r) => r.table)).not.toContain(t);
  });

  it('never reads the rooms of a workspace whose switch is off', async () => {
    const db = world();
    db.rooms = [room()];
    db.switches[`${A}:deal_room_summary`] = false;
    await runCaseAgents(db.client, NOW);
    expect(
      db.rpcs
        .filter((r) => r.fn === 'agent_deal_room_summary_rooms')
        .map((r) => r.args.p_account_id)
    ).toEqual([B]);
    expect(m.proposeRoom).not.toHaveBeenCalled();
  });

  it('counts a duplicate as skipped and a refusal as refused', async () => {
    const db = world();
    db.tables.change_check_findings = [];
    db.timers = [];
    db.rooms = [room(), room({ room_id: RB })];
    m.proposeRoom
      .mockResolvedValueOnce({ ok: false, code: 'ALREADY_PROPOSED' })
      .mockResolvedValueOnce({ ok: false, code: 'NO_ASSIGNEE' });
    const out = await runCaseAgents(db.client, NOW);
    expect(out).toMatchObject({ proposed: 0, skipped: 1, refused: 1 });
  });

  it('counts a failed rooms read for it alone: the case agents and the bank pack still propose', async () => {
    const db = world();
    db.roomsError = true;
    db.bankPack = [
      {
        account_id: A,
        case_id: K2,
        bank_code: 'ENBD',
        since: '2026-12-14T07:00:00.000Z',
        assignee: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      },
    ];
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    err.mockRestore();
    expect(new Set(m.propose.mock.calls.map(([, i]) => i.agent))).toEqual(
      new Set(['missing_docs', 'sla_risk', 'bank_pack'])
    );
    expect(m.proposeRoom).not.toHaveBeenCalled();
    // One failure per workspace (the stand-in fails both), no more.
    expect(out.failed).toBe(2);
    expect(out.proposed).toBe(5);
  });

  it('still runs when the case agents of the workspace failed', async () => {
    const db = world();
    db.rooms = [room()];
    db.failTable = 'change_check_findings';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    err.mockRestore();
    expect(m.proposeRoom).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ proposed: 1, failed: 2, workspaces: 1 });
  });
});

describe('runCaseAgents: meeting_tasks and flow_failures (452)', () => {
  const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const SB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
  const F1 = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
  const FB = 'ffffffff-ffff-4fff-8fff-fffffffffffb';
  const SENDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const ENDED = '2026-12-13T09:00:00.000Z';
  const SINCE = '2026-12-12T08:00:00.123Z';
  const item = (over: Row = {}): Row => ({
    account_id: A,
    session_id: S1,
    item_index: 0,
    item_count: 2,
    ended_at: ENDED,
    assignee: SENDER,
    ...over,
  });
  const flow = (over: Row = {}): Row => ({
    account_id: A,
    flow_id: F1,
    since: SINCE,
    failed_runs: 3,
    assignee: SENDER,
    ...over,
  });
  /** No case trigger: only the 452 agents have rows. */
  const quiet = () => {
    const db = world();
    db.tables.change_check_findings = [];
    db.timers = [];
    return db;
  };

  it('proposes each item and flow per workspace, through their own propose functions', async () => {
    const db = quiet();
    // The stand-in answers every workspace with every row: each run must
    // keep only its own.
    db.meetingItems = [
      item(),
      item({ item_index: 1 }),
      item({ account_id: B, session_id: SB }),
    ];
    db.failedFlows = [flow(), flow({ account_id: B, flow_id: FB })];
    const out = await runCaseAgents(db.client, NOW);
    expect(m.proposeMeeting.mock.calls).toEqual([
      [
        db.client,
        {
          accountId: A,
          sessionId: S1,
          itemIndex: 0,
          itemCount: 2,
          endedAt: ENDED,
          assignee: SENDER,
        },
      ],
      [
        db.client,
        {
          accountId: A,
          sessionId: S1,
          itemIndex: 1,
          itemCount: 2,
          endedAt: ENDED,
          assignee: SENDER,
        },
      ],
      [
        db.client,
        {
          accountId: B,
          sessionId: SB,
          itemIndex: 0,
          itemCount: 2,
          endedAt: ENDED,
          assignee: SENDER,
        },
      ],
    ]);
    expect(m.proposeFlow.mock.calls).toEqual([
      [
        db.client,
        {
          accountId: A,
          flowId: F1,
          since: SINCE,
          failedRuns: 3,
          assignee: SENDER,
        },
      ],
      [
        db.client,
        {
          accountId: B,
          flowId: FB,
          since: SINCE,
          failedRuns: 3,
          assignee: SENDER,
        },
      ],
    ]);
    const argsOf = (fn: string) =>
      db.rpcs.filter((r) => r.fn === fn).map((r) => r.args);
    expect(argsOf('agent_meeting_task_items')).toEqual(
      [A, B].map((id) => ({
        p_account_id: id,
        p_now: NOW.toISOString(),
        p_limit: TRIGGER_MAX,
      }))
    );
    expect(argsOf('agent_flow_failure_flows')).toEqual(
      [A, B].map((id) => ({
        p_account_id: id,
        p_now: NOW.toISOString(),
        p_min_failures: FLOW_FAILURE_MIN,
        p_limit: TRIGGER_MAX,
      }))
    );
    expect(out).toEqual({
      workspaces: 2,
      proposed: 5,
      refused: 0,
      skipped: 0,
      failed: 0,
    });
    // No case agent was handed their rows, and no case table was read.
    expect(m.propose).not.toHaveBeenCalled();
    for (const t of ['cases', 'agent_proposals', 'case_tasks'])
      expect(db.reads.map((r) => r.table)).not.toContain(t);
  });

  it('asks each switch per workspace, and never reads the rows of an agent switched off', async () => {
    const db = quiet();
    db.meetingItems = [item(), item({ account_id: B, session_id: SB })];
    db.failedFlows = [flow(), flow({ account_id: B, flow_id: FB })];
    db.switches[`${A}:meeting_tasks`] = false;
    db.switches[`${B}:flow_failures`] = false;
    await runCaseAgents(db.client, NOW);
    const asked = (fn: string) =>
      db.rpcs.filter((r) => r.fn === fn).map((r) => r.args.p_account_id);
    expect(asked('agent_meeting_task_items')).toEqual([B]);
    expect(asked('agent_flow_failure_flows')).toEqual([A]);
    expect(m.proposeMeeting.mock.calls.map(([, i]) => i.accountId)).toEqual([
      B,
    ]);
    expect(m.proposeFlow.mock.calls.map(([, i]) => i.accountId)).toEqual([A]);
    expect(
      db.rpcs
        .filter((r) => r.fn === 'agent_enabled')
        .map((r) => `${r.args.p_account_id}:${r.args.p_agent}`)
    ).toEqual(
      expect.arrayContaining([
        `${A}:meeting_tasks`,
        `${A}:flow_failures`,
        `${B}:meeting_tasks`,
        `${B}:flow_failures`,
      ])
    );
  });

  it('proposes nothing for an agent whose switch could not be read (fail closed)', async () => {
    const db = quiet();
    db.meetingItems = [item()];
    db.failedFlows = [flow()];
    db.switches[`${A}:meeting_tasks`] = 'error';
    db.switches[`${A}:flow_failures`] = 'error';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    err.mockRestore();
    expect(m.proposeMeeting).not.toHaveBeenCalled();
    expect(m.proposeFlow).not.toHaveBeenCalled();
    expect(
      db.rpcs
        .filter(
          (r) =>
            r.fn === 'agent_meeting_task_items' ||
            r.fn === 'agent_flow_failure_flows'
        )
        .map((r) => r.args.p_account_id)
    ).not.toContain(A);
    // One failure each, in that workspace alone.
    expect(out.failed).toBe(2);
  });

  it('counts a duplicate as skipped and a refusal as refused', async () => {
    const db = quiet();
    db.meetingItems = [item(), item({ item_index: 1 })];
    db.failedFlows = [flow()];
    m.proposeMeeting
      .mockResolvedValueOnce({ ok: false, code: 'ALREADY_PROPOSED' })
      .mockResolvedValueOnce({ ok: false, code: 'NO_ASSIGNEE' });
    m.proposeFlow.mockResolvedValueOnce({
      ok: false,
      code: 'ALREADY_PROPOSED',
    });
    const out = await runCaseAgents(db.client, NOW);
    expect(out).toMatchObject({
      proposed: 0,
      skipped: 2,
      refused: 1,
      failed: 0,
    });
  });

  it('counts a failed read for that agent alone: every other agent still proposes', async () => {
    const db = world();
    db.rooms = [
      {
        account_id: A,
        room_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        since: '2026-12-13T08:00:00.000Z',
        new_messages: 23,
        assignee: SENDER,
      },
    ];
    db.meetingItems = [item()];
    db.failedFlows = [flow()];
    db.meetingItemsError = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    let out = await runCaseAgents(db.client, NOW);
    expect(m.proposeMeeting).not.toHaveBeenCalled();
    expect(m.proposeFlow).toHaveBeenCalledTimes(1);
    expect(m.proposeRoom).toHaveBeenCalledTimes(1);
    expect(m.propose).toHaveBeenCalled();
    // One failure per workspace (the stand-in fails both), no more.
    expect(out.failed).toBe(2);

    m.propose.mockClear();
    m.proposeRoom.mockClear();
    m.proposeFlow.mockClear();
    db.meetingItemsError = false;
    db.failedFlowsError = true;
    out = await runCaseAgents(db.client, NOW);
    err.mockRestore();
    expect(m.proposeFlow).not.toHaveBeenCalled();
    expect(m.proposeMeeting).toHaveBeenCalledTimes(1);
    expect(m.proposeRoom).toHaveBeenCalledTimes(1);
    expect(m.propose).toHaveBeenCalled();
    expect(out.failed).toBe(2);
  });

  it('still runs when the case agents and the deal room summary failed', async () => {
    const db = world();
    db.failTable = 'change_check_findings';
    db.roomsError = true;
    db.meetingItems = [item()];
    db.failedFlows = [flow()];
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runCaseAgents(db.client, NOW);
    err.mockRestore();
    expect(m.proposeMeeting).toHaveBeenCalledTimes(1);
    expect(m.proposeFlow).toHaveBeenCalledTimes(1);
    // Two failures (case agents, rooms) in each of the two workspaces.
    expect(out).toMatchObject({ proposed: 2, failed: 4, workspaces: 1 });
  });

  it('a workspace with only stray rows is not counted as active', async () => {
    const db = quiet();
    db.meetingItems = [item({ assignee: null })];
    db.failedFlows = [flow({ failed_runs: 0 })];
    const out = await runCaseAgents(db.client, NOW);
    expect(m.proposeMeeting).not.toHaveBeenCalled();
    expect(m.proposeFlow).not.toHaveBeenCalled();
    expect(out.workspaces).toBe(0);
  });
});

describe('the tables an agent run reads directly', () => {
  // A stand-in database cannot say what the real one refuses: the read of
  // case_withdrawal_requests passed every test here and failed in every
  // real run until 434. verify-case-agents.sql reads each table as the
  // service role, in a real database.
  it('are the ones verify-case-agents.sql reads as the service role', () => {
    const root = process.cwd();
    const read = (file: string) =>
      readFileSync(join(root, 'src/lib/agent-work', file), 'utf8');
    const runner = read('agents/runner.ts');
    const proposals = read('proposals.ts');
    const named = (src: string) =>
      [...src.matchAll(/\.from\(\s*'(\w+)'\s*\)/g)].map((x) => x[1]);
    const paged = [...runner.matchAll(/byIds<[^(]*>\(\s*db,\s*'(\w+)'/g)].map(
      (x) => x[1]
    );
    // Every read is one of the spellings above, bar byIds itself and the
    // `.from(table)` inside it: one written another way would go unseen.
    const count = (src: string, re: RegExp) => [...src.matchAll(re)].length;
    expect(count(runner, /\.from\(/g)).toBe(named(runner).length + 1);
    expect(count(runner, /\bbyIds\b/g)).toBe(paged.length + 1);
    expect(count(proposals, /\.from\(/g)).toBe(named(proposals).length);
    const direct = [...named(runner), ...paged, ...named(proposals)];
    const list =
      /6a\. what an agent run reads directly[^]*?FOREACH t IN ARRAY ARRAY\[([^\]]*)\]/.exec(
        readFileSync(join(root, 'supabase/ci/verify-case-agents.sql'), 'utf8')
      )?.[1] ?? '';
    const checked = [...list.matchAll(/'(\w+)'/g)].map((x) => x[1]);
    expect(direct.length).toBeGreaterThan(5);
    expect(checked).toEqual([...new Set(direct)].sort());
  });
});
