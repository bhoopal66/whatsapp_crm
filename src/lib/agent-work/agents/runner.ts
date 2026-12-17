/**
 * The agents' cron runner (phase 2, migration 431; phase 3a, 433; phase
 * 3b, 436; phase 4a, 452).
 * Each run, with the service-role client:
 *
 *  1. Per workspace (so one busy workspace never uses up the run's
 *     budget for the others): reads at most TRIGGER_MAX open
 *     `case_stage_docs_missing` findings (427), newest first, the
 *     running SLA timers at risk of that workspace
 *     (`agent_sla_risk_timers`, with the one constant SLA_RISK_SHARE),
 *     and its open Review cases ready to build with no ready build yet
 *     (`agent_bank_pack_cases`, each with the person who would build it).
 *  2. Per agent: `agent_enabled` (a missing row is on; an
 *     error is off, so nothing is proposed on a switch it could not read).
 *     Then reads only that workspace's rows (every read filtered by its
 *     account_id, and again in TS): the cases, their live withdrawal
 *     requests, the agent's proposals on them (open ones, and any since
 *     the oldest trigger), unfinished case tasks, and for missing_docs the
 *     checklist (status and labels) and the desk's open document tasks.
 *  3. Plans with the pure planners (`missing-docs.ts`, `sla-risk.ts`,
 *     `bank-pack.ts`) and proposes each through `proposeCaseAction`, which
 *     picks the assignee (the case's agent, else its coordinator; for
 *     bank_pack the person the row names, still checked) and runs
 *     nothing. bank_pack's ready cases are read only while its switch is
 *     on, and a failure of its reads or plan counts for it alone.
 *  4. Phase 3b (436), in its own block after the case agents and apart
 *     from them: deal_room_summary's switch, then the workspace's rooms
 *     with enough new group messages (`agent_deal_room_summary_rooms`),
 *     planned by `deal-room-summary.ts` and proposed through
 *     `proposeDealRoomSummary` (no case read). A throw there is one
 *     failure for it alone; a case agents' failure never stops it.
 *  5. Phase 4a (452), after it, each agent in a block of its own:
 *     meeting_tasks (its switch, then `agent_meeting_task_items`, one row
 *     per action item still to propose, planned by `meeting-tasks.ts`
 *     and proposed through `proposeMeetingTask`) and flow_failures (its
 *     switch, then `agent_flow_failure_flows` at FLOW_FAILURE_MIN,
 *     planned by `flow-failures.ts` and proposed through
 *     `proposeFlowFailure`). No case read; a throw is one failure for
 *     that agent alone.
 *
 * Never throws: a failed workspace is counted and logged by id only, and
 * the run goes on. Rule-based: nothing here reaches an AI provider.
 * Server-only. docs/agents/agent-work.md.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  proposeCaseAction,
  proposeDealRoomSummary,
  proposeFlowFailure,
  proposeMeetingTask,
} from '../proposals';

import { planBankPack, type BankPackRow } from './bank-pack';
import {
  planDealRoomSummary,
  type DealRoomSummaryRow,
} from './deal-room-summary';
import { planFlowFailures, type FlowFailureRow } from './flow-failures';
import {
  CASE_AGENT_KEYS,
  FLOW_FAILURE_MIN,
  OPEN_PROPOSAL_STATUSES,
  RECORD_AGENT_KEYS,
  SLA_RISK_SHARE,
  SUMMARY_MIN_MESSAGES,
  type AgentKey,
  type RecordAgentKey,
} from './keys';
import { planMeetingTasks, type MeetingTaskRow } from './meeting-tasks';
import {
  MISSING_DOCS_CHECK,
  planMissingDocs,
  type MissingDocsFinding,
} from './missing-docs';
import type {
  CaseRow,
  PlannedProposal,
  ProposalRow,
  WithdrawalRow,
} from './plan';
import { planSlaRisk, type SlaTimerRow } from './sla-risk';

/** Open findings, and timers, one run reads at most per workspace. */
export const TRIGGER_MAX = 100;
/** Workspaces one run visits at most. */
export const ACCOUNTS_MAX = 1000;
/** The most ids one `in` filter carries. */
const IN_MAX = 100;
/** Unfinished case tasks: 123's statuses other than done. */
const UNFINISHED_TASKS = ['open', 'blocked'] as const;

export interface CaseAgentsSummary {
  /** Workspaces with at least one trigger row. */
  workspaces: number;
  proposed: number;
  /** Planned but refused by proposeCaseAction (no assignee, ...). */
  refused: number;
  /** Planned, but the same action was already open (the unique index). */
  skipped: number;
  /** Workspaces whose run failed. */
  failed: number;
}

type Db = SupabaseClient;
type DbError = { message: string } | null;

const uniq = <T>(xs: readonly T[]) => [...new Set(xs)];

function chunks<T>(xs: readonly T[], size = IN_MAX): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

const fail = (what: string, err: { message: string }) =>
  new Error(`${what}: ${err.message}`);

/** More filters on a workspace read. */
interface Narrow {
  eq?: Record<string, string>;
  in?: Record<string, readonly string[]>;
  gte?: readonly [string, string];
  like?: readonly [string, string];
}

/** Rows of one workspace's table whose `column` is one of `ids`. */
async function byIds<T>(
  db: Db,
  table: string,
  columns: string,
  accountId: string,
  column: string,
  ids: readonly string[],
  extra: Narrow = {}
): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunks(uniq(ids))) {
    let q = db
      .from(table)
      .select(columns)
      .eq('account_id', accountId)
      .in(column, part);
    for (const [k, v] of Object.entries(extra.eq ?? {})) q = q.eq(k, v);
    for (const [k, v] of Object.entries(extra.in ?? {})) q = q.in(k, [...v]);
    if (extra.gte) q = q.gte(extra.gte[0], extra.gte[1]);
    if (extra.like) q = q.like(extra.like[0], extra.like[1]);
    const { data, error } = (await q) as { data: unknown; error: DbError };
    if (error) throw fail(`${table} not read`, error);
    out.push(...((data ?? []) as T[]));
  }
  // Tenancy: whatever came back, only this workspace's rows count.
  return out.filter(
    (r) => (r as { account_id?: unknown }).account_id === accountId
  );
}

interface CaseInfo extends CaseRow {
  bank_code: string | null;
  product: string | null;
}

interface Triggers {
  findings: (MissingDocsFinding & { account_id: string })[];
  timers: (SlaTimerRow & { account_id: string })[];
}

type BankPackRows = (BankPackRow & { account_id: string })[];

async function readTriggers(
  db: Db,
  accountId: string,
  now: Date
): Promise<Triggers> {
  const f = (await db
    .from('change_check_findings')
    .select('id, account_id, case_id, created_at, evidence')
    .eq('account_id', accountId)
    .eq('check_key', MISSING_DOCS_CHECK)
    .eq('status', 'open')
    .order('created_at', { ascending: false })
    .limit(TRIGGER_MAX)) as { data: unknown; error: DbError };
  if (f.error) throw fail('findings not read', f.error);
  const t = (await db.rpc('agent_sla_risk_timers', {
    p_account_id: accountId,
    p_now: now.toISOString(),
    p_share: SLA_RISK_SHARE,
    p_limit: TRIGGER_MAX,
  })) as { data: unknown; error: DbError };
  if (t.error) throw fail('timers not read', t.error);
  // Tenancy: whatever came back, only this workspace's rows count.
  const mine = <T extends { account_id: unknown }>(rows: unknown) =>
    ((rows ?? []) as T[]).filter((r) => r.account_id === accountId);
  return {
    findings: mine<Triggers['findings'][number]>(f.data),
    timers: mine<Triggers['timers'][number]>(t.data),
  };
}

/**
 * The bank pack's ready cases, read only while the agent is on and apart
 * from the other triggers: a failure here is that agent's alone.
 */
async function readBankPack(
  db: Db,
  accountId: string,
  now: Date
): Promise<BankPackRows> {
  const b = (await db.rpc('agent_bank_pack_cases', {
    p_account_id: accountId,
    p_now: now.toISOString(),
    p_limit: TRIGGER_MAX,
  })) as { data: unknown; error: DbError };
  if (b.error) throw fail('ready cases not read', b.error);
  // Tenancy: whatever came back, only this workspace's rows count.
  return ((b.data ?? []) as BankPackRows).filter(
    (r) => r.account_id === accountId
  );
}

/** The workspaces one run visits. */
async function readAccounts(db: Db): Promise<string[]> {
  const { data, error } = (await db
    .from('accounts')
    .select('id')
    .order('id', { ascending: true })
    .limit(ACCOUNTS_MAX)) as { data: unknown; error: DbError };
  if (error) throw fail('workspaces not read', error);
  return ((data ?? []) as { id: unknown }[])
    .map((a) => a.id)
    .filter((id): id is string => typeof id === 'string' && id !== '');
}

async function enabled(
  db: Db,
  accountId: string,
  agent: AgentKey
): Promise<boolean> {
  const { data, error } = await db.rpc('agent_enabled', {
    p_account_id: accountId,
    p_agent: agent,
  });
  if (error) throw fail('switch not read', error);
  return data === true;
}

/** The agent's proposals on the cases: open ones, and any since `since`. */
async function readProposals(
  db: Db,
  accountId: string,
  agent: AgentKey,
  caseIds: readonly string[],
  since: string
): Promise<ProposalRow[]> {
  const cols =
    'id, account_id, case_id, agent, action_hash, status, created_at';
  const open = await byIds<ProposalRow>(
    db,
    'agent_proposals',
    cols,
    accountId,
    'case_id',
    caseIds,
    { eq: { agent }, in: { status: OPEN_PROPOSAL_STATUSES } }
  );
  const recent = await byIds<ProposalRow>(
    db,
    'agent_proposals',
    cols,
    accountId,
    'case_id',
    caseIds,
    { eq: { agent }, gte: ['created_at', since] }
  );
  // An open proposal made since the trigger is in both reads: once each
  // (by id), or the per-case cap would count it twice.
  const byId = new Map<string | ProposalRow, ProposalRow>();
  for (const p of [...open, ...recent]) byId.set(p.id ?? p, p);
  return [...byId.values()];
}

const earliest = (times: readonly string[]) =>
  new Date(Math.min(...times.map((t) => Date.parse(t)))).toISOString();

/**
 * The cases among `caseIds` with a live withdrawal request. Through 434's
 * function: 429 leaves its table closed, to the service role too.
 */
async function liveWithdrawals(
  db: Db,
  accountId: string,
  caseIds: readonly string[]
): Promise<WithdrawalRow[]> {
  if (caseIds.length === 0) return [];
  const { data, error } = (await db.rpc('case_live_withdrawals', {
    p_account_id: accountId,
    p_case_ids: [...caseIds],
  })) as { data: unknown; error: DbError };
  if (error) throw fail('live withdrawals not read', error);
  // Tenancy: whatever came back, only this workspace's rows count.
  return ((data ?? []) as (WithdrawalRow & { account_id: string })[]).filter(
    (r) => r.account_id === accountId
  );
}

/** The shared reads of one workspace for one agent. */
async function caseContext(
  db: Db,
  accountId: string,
  agent: AgentKey,
  caseIds: readonly string[],
  since: string,
  { tasks = true }: { tasks?: boolean } = {}
) {
  const cases = await byIds<CaseInfo>(
    db,
    'cases',
    'id, account_id, closed_at, bank_code, product',
    accountId,
    'id',
    caseIds
  );
  const open = cases.filter((c) => c.closed_at === null).map((c) => c.id);
  const withdrawals = await liveWithdrawals(db, accountId, open);
  const proposals = await readProposals(db, accountId, agent, open, since);
  const openTasks = tasks
    ? await byIds<{ case_id: string; title: string }>(
        db,
        'case_tasks',
        'account_id, case_id, title',
        accountId,
        'case_id',
        open,
        { in: { status: UNFINISHED_TASKS } }
      )
    : [];
  return { accountId, cases, open, withdrawals, proposals, openTasks };
}

async function planMissingDocsFor(
  db: Db,
  accountId: string,
  findings: Triggers['findings']
): Promise<PlannedProposal[]> {
  const caseIds = uniq(findings.map((f) => f.case_id));
  const ctx = await caseContext(
    db,
    accountId,
    'missing_docs',
    caseIds,
    earliest(findings.map((f) => f.created_at))
  );
  const docs = await byIds<{
    case_id: string;
    doc_key: string;
    status: string;
  }>(
    db,
    'case_documents',
    'account_id, case_id, doc_key, status',
    accountId,
    'case_id',
    ctx.open
  );
  // The checklist labels: the case's bank and product (product matched
  // as 123 does, trimmed and case-insensitive).
  const product = (p: unknown) =>
    String(p ?? '')
      .trim()
      .toLowerCase();
  const banks = uniq(
    ctx.cases.map((c) => c.bank_code).filter((b): b is string => !!b)
  );
  const reqs = await byIds<{
    bank_code: string;
    product: string;
    doc_key: string;
    label: string;
  }>(
    db,
    'case_doc_requirements',
    'account_id, bank_code, product, doc_key, label',
    accountId,
    'bank_code',
    banks
  );
  const labels = ctx.cases.flatMap((c) =>
    reqs
      .filter(
        (r) =>
          r.bank_code === c.bank_code &&
          c.product !== null &&
          product(r.product) === product(c.product)
      )
      .map((r) => ({ case_id: c.id, doc_key: r.doc_key, label: r.label }))
  );
  // The desk's open document tasks (`runDeskDocTasks`): a `tasks` row per
  // file, its case and file in meta; the file names the doc key.
  const desk = await byIds<{ meta: unknown }>(
    db,
    'tasks',
    'account_id, meta',
    accountId,
    'meta->>desk_case_id',
    ctx.open,
    {
      eq: { source: 'automation', status: 'open' },
      like: ['source_ref', 'desk_doc:%'],
    }
  );
  const fileIds = desk
    .map((t) => (t.meta as { desk_file_id?: unknown } | null)?.desk_file_id)
    .filter((id): id is string => typeof id === 'string');
  const files = await byIds<{ case_id: string; doc_key: string | null }>(
    db,
    'case_document_files',
    'account_id, id, case_id, doc_key',
    accountId,
    'id',
    fileIds
  );
  return planMissingDocs({
    accountId,
    cases: ctx.cases,
    withdrawals: ctx.withdrawals,
    proposals: ctx.proposals,
    findings,
    docs,
    labels,
    openTasks: ctx.openTasks,
    deskDocTasks: files
      .filter((f): f is { case_id: string; doc_key: string } => !!f.doc_key)
      .map((f) => ({ case_id: f.case_id, doc_key: f.doc_key })),
  });
}

async function planSlaRiskFor(
  db: Db,
  accountId: string,
  timers: Triggers['timers'],
  now: Date
): Promise<PlannedProposal[]> {
  const ctx = await caseContext(
    db,
    accountId,
    'sla_risk',
    uniq(timers.map((t) => t.case_id)),
    earliest(timers.map((t) => t.started_at))
  );
  return planSlaRisk({
    accountId,
    cases: ctx.cases,
    withdrawals: ctx.withdrawals,
    proposals: ctx.proposals,
    timers,
    openTasks: ctx.openTasks,
    now,
  });
}

async function planBankPackFor(db: Db, accountId: string, rows: BankPackRows) {
  const ctx = await caseContext(
    db,
    accountId,
    'bank_pack',
    uniq(rows.map((r) => r.case_id)),
    earliest(rows.map((r) => r.since)),
    { tasks: false }
  );
  return planBankPack({
    accountId,
    cases: ctx.cases,
    withdrawals: ctx.withdrawals,
    proposals: ctx.proposals,
    rows,
  });
}

/** Counts one proposal's outcome into the run's summary. */
function count(
  summary: CaseAgentsSummary,
  out: { ok: true } | { ok: false; code: string }
) {
  if (out.ok) summary.proposed += 1;
  // Another run (or an approval since the read) got there first.
  else if (out.code === 'ALREADY_PROPOSED') summary.skipped += 1;
  else summary.refused += 1;
}

/**
 * The case agents in one workspace. Calls `seen` once it has a trigger
 * row; throws when a read shared by the case agents fails (the caller
 * counts it). bank_pack's own failure is counted here, for it alone.
 */
async function runCaseAgentsIn(
  db: Db,
  accountId: string,
  now: Date,
  summary: CaseAgentsSummary,
  seen: () => void
): Promise<void> {
  // bank_pack's failure is its own, in its reads and in its plan: the
  // other two agents still run for that workspace.
  const bankPackFailed = (err: unknown) => {
    summary.failed += 1;
    console.error(
      `[case-agents] bank_pack in workspace ${accountId} failed:`,
      err instanceof Error ? err.message : 'error'
    );
  };

  const triggers = await readTriggers(db, accountId, now);
  // Read only while the agent is on.
  let bankPack: BankPackRows = [];
  try {
    if (await enabled(db, accountId, 'bank_pack'))
      bankPack = await readBankPack(db, accountId, now);
  } catch (err) {
    bankPackFailed(err);
  }
  if (
    triggers.findings.length === 0 &&
    triggers.timers.length === 0 &&
    bankPack.length === 0
  )
    return;
  seen();
  const planned: PlannedProposal[] = [];
  for (const agent of CASE_AGENT_KEYS) {
    const rows =
      agent === 'bank_pack'
        ? bankPack
        : agent === 'missing_docs'
          ? triggers.findings
          : triggers.timers;
    if (rows.length === 0) continue;
    // bank_pack rows exist only when its switch was on, read above.
    if (agent !== 'bank_pack' && !(await enabled(db, accountId, agent)))
      continue;
    if (agent === 'bank_pack') {
      try {
        const plan = await planBankPackFor(db, accountId, rows as BankPackRows);
        planned.push(...plan.planned);
      } catch (err) {
        bankPackFailed(err);
      }
    } else
      planned.push(
        ...(agent === 'missing_docs'
          ? await planMissingDocsFor(
              db,
              accountId,
              rows as Triggers['findings']
            )
          : await planSlaRiskFor(
              db,
              accountId,
              rows as Triggers['timers'],
              now
            ))
      );
  }
  for (const p of planned) {
    count(
      summary,
      await proposeCaseAction(db, {
        accountId,
        agent: p.agent,
        tool: p.tool,
        args: p.args,
        caseId: p.caseId,
        reason: p.reason,
        ...(p.assignee !== undefined ? { assignee: p.assignee } : {}),
      })
    );
  }
}

/**
 * deal_room_summary (436) in one workspace: its switch, then its rooms
 * (`agent_deal_room_summary_rooms`, at the one SUMMARY_MIN_MESSAGES),
 * then one `proposeDealRoomSummary` per planned room. Never a case
 * read. Calls `seen` once it has a room; throws on a failed read (the
 * caller counts it for this agent alone).
 */
async function runDealRoomSummaryIn(
  db: Db,
  accountId: string,
  now: Date,
  summary: CaseAgentsSummary,
  seen: () => void
): Promise<void> {
  if (!(await enabled(db, accountId, 'deal_room_summary'))) return;
  const { data, error } = (await db.rpc('agent_deal_room_summary_rooms', {
    p_account_id: accountId,
    p_now: now.toISOString(),
    p_min_messages: SUMMARY_MIN_MESSAGES,
    p_limit: TRIGGER_MAX,
  })) as { data: unknown; error: DbError };
  if (error) throw fail('rooms not read', error);
  const planned = planDealRoomSummary({
    accountId,
    rows: (data ?? []) as DealRoomSummaryRow[],
  });
  if (planned.length === 0) return;
  seen();
  for (const p of planned)
    count(summary, await proposeDealRoomSummary(db, { accountId, ...p }));
}

/**
 * meeting_tasks (452) in one workspace: its switch, then the action items
 * still to propose (`agent_meeting_task_items`, at most TRIGGER_MAX),
 * then one `proposeMeetingTask` per planned item. Never a case read.
 * Calls `seen` once it has an item; throws on a failed read (the caller
 * counts it for this agent alone).
 */
async function runMeetingTasksIn(
  db: Db,
  accountId: string,
  now: Date,
  summary: CaseAgentsSummary,
  seen: () => void
): Promise<void> {
  if (!(await enabled(db, accountId, 'meeting_tasks'))) return;
  const { data, error } = (await db.rpc('agent_meeting_task_items', {
    p_account_id: accountId,
    p_now: now.toISOString(),
    p_limit: TRIGGER_MAX,
  })) as { data: unknown; error: DbError };
  if (error) throw fail('meeting items not read', error);
  const planned = planMeetingTasks({
    accountId,
    rows: (data ?? []) as MeetingTaskRow[],
    now,
  });
  if (planned.length === 0) return;
  seen();
  for (const p of planned)
    count(summary, await proposeMeetingTask(db, { accountId, ...p }));
}

/**
 * flow_failures (452) in one workspace: its switch, then its active flows
 * that failed (`agent_flow_failure_flows`, at FLOW_FAILURE_MIN, at most
 * TRIGGER_MAX), then one `proposeFlowFailure` per planned flow. Never a
 * case read. Calls `seen` once it has a flow; throws on a failed read
 * (the caller counts it for this agent alone).
 */
async function runFlowFailuresIn(
  db: Db,
  accountId: string,
  now: Date,
  summary: CaseAgentsSummary,
  seen: () => void
): Promise<void> {
  if (!(await enabled(db, accountId, 'flow_failures'))) return;
  const { data, error } = (await db.rpc('agent_flow_failure_flows', {
    p_account_id: accountId,
    p_now: now.toISOString(),
    p_min_failures: FLOW_FAILURE_MIN,
    p_limit: TRIGGER_MAX,
  })) as { data: unknown; error: DbError };
  if (error) throw fail('failed flows not read', error);
  const planned = planFlowFailures({
    accountId,
    rows: (data ?? []) as FlowFailureRow[],
    now,
  });
  if (planned.length === 0) return;
  seen();
  for (const p of planned)
    count(summary, await proposeFlowFailure(db, { accountId, ...p }));
}

/** Each record agent's block (`RECORD_AGENT_KEYS`), by its key. */
const RECORD_AGENT_RUNS: Record<
  RecordAgentKey,
  (
    db: Db,
    accountId: string,
    now: Date,
    summary: CaseAgentsSummary,
    seen: () => void
  ) => Promise<void>
> = {
  deal_room_summary: runDealRoomSummaryIn,
  meeting_tasks: runMeetingTasksIn,
  flow_failures: runFlowFailuresIn,
};

/** One run over every workspace with a trigger row. Never throws. */
export async function runCaseAgents(
  db: Db,
  now: Date = new Date()
): Promise<CaseAgentsSummary> {
  const summary: CaseAgentsSummary = {
    workspaces: 0,
    proposed: 0,
    refused: 0,
    skipped: 0,
    failed: 0,
  };
  let accounts: string[];
  try {
    accounts = await readAccounts(db);
  } catch (err) {
    console.error(
      '[case-agents] workspaces not read:',
      err instanceof Error ? err.message : 'error'
    );
    summary.failed += 1;
    return summary;
  }

  for (const accountId of accounts) {
    let active = false;
    const seen = () => {
      active = true;
    };
    try {
      await runCaseAgentsIn(db, accountId, now, summary, seen);
    } catch (err) {
      summary.failed += 1;
      console.error(
        `[case-agents] workspace ${accountId} failed:`,
        err instanceof Error ? err.message : 'error'
      );
    }
    // Each record agent's own block (the deal room summary, then phase
    // 4a's two): whatever the agents before it did, and whatever fails
    // here is one failure for that agent alone.
    for (const agent of RECORD_AGENT_KEYS) {
      try {
        await RECORD_AGENT_RUNS[agent](db, accountId, now, summary, seen);
      } catch (err) {
        summary.failed += 1;
        console.error(
          `[case-agents] ${agent} in workspace ${accountId} failed:`,
          err instanceof Error ? err.message : 'error'
        );
      }
    }
    if (active) summary.workspaces += 1;
  }
  return summary;
}
