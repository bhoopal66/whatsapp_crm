/**
 * The change checker's cron runner (427). Each run, with the service-role
 * client:
 *
 *  1. Reads the changes of the last CHANGE_CHECK_LOOKBACK_MS, newest
 *     first and page-limited: stage moves to Approved or a final stage
 *     (`case_stage_history`) and case files registered or passed
 *     (`case_document_files`). The whole window is read again each run;
 *     the rules decide on the rows as they are now, and a change already
 *     found is skipped (or loses its insert to the UNIQUE). Newest first,
 *     so a burst past the page cap delays the oldest changes, never a new
 *     one. (`fairDueRows` does not fit: a checked row never leaves the
 *     window, so the oldest page would be all a busy install ever read.)
 *  2. Per workspace, skips every check `change_check_enabled` turns off,
 *     reads only that workspace's rows (the cases tenancy rule: a row is
 *     checked in its own account) and runs the pure rules (`rules.ts`).
 *     The stage rules judge the case as it was at the move: the move's
 *     own record of missing documents (`change_check_stage_docs`) and
 *     the tasks' status log up to the move (`case_task_status_log`).
 *  3. Inserts each new finding; only an insert that created the row rings.
 *     A row an executed agent proposal produced (428) adds the proposal's
 *     id and agent key to the finding's evidence; the maker is unchanged.
 *     The bell goes to the maker and to the checker
 *     (`change_check_checker`), once each, never to a deactivated person
 *     or a bank guest; meta is {case_id, finding_id, check_key} only. A
 *     bell the database refused gives the finding back (deleted, so the
 *     next run finds it again); one whose answer was lost keeps it, as a
 *     missed bell costs less than a second one
 *     (lib/whatsapp/reconnect-reminders.ts).
 *  4. Re-reads open findings and marks resolved those whose problem has
 *     cleared. A finding of a check turned off stays as it is.
 *
 * Never throws: a failure is counted (and logged by id only) and the run
 * goes on with the next workspace or finding.
 *
 * Server-only. `db` must be the service-role client.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { FINAL_STAGES } from '@/lib/cases/types';

import { changeCheckBell } from './bell';
import {
  CHANGE_CHECK_BELL_TYPE,
  CHANGE_CHECK_KEYS,
  type ChangeCheckKey,
} from './keys';
import {
  CHECKED_STAGES,
  DOCS_REQUIRED_STAGES,
  fileExpiredPassed,
  fileWrongContact,
  finalOpenTasks,
  MISSING_DOC_STATUSES,
  stageDocsMissing,
  UNFINISHED_TASK_STATUSES,
  type CaseDocumentRow,
  type CaseFileRow,
  type CaseTaskRow,
  type CaseTaskStatusLogRow,
  type ChangeFinding,
  type CustomerDocumentRow,
  type StageChangeRow,
  type StageDocsSnapshotRow,
} from './rules';

/** How far back a run looks for changes. */
export const CHANGE_CHECK_LOOKBACK_MS = 48 * 3_600_000;
/** Rows per page; also the most ids one `in` filter carries. */
export const CHANGE_CHECK_PAGE = 100;
/** Pages of each kind of change (and of open findings) one run reads. */
export const CHANGE_CHECK_MAX_PAGES = 20;

const STAGE_COLUMNS = 'id, account_id, case_id, to_stage, actor_id, changed_at';
const FILE_COLUMNS =
  'id, account_id, case_id, customer_document_id, doc_key, status, expires_on, passed_at, classified_by, registered_by';

export interface ChangeCheckSummary {
  /** Changes read (stage moves + files). */
  scanned: number;
  /** Findings this run created. */
  found: number;
  /** Bells written. */
  notified: number;
  /** Open findings whose problem has cleared. */
  resolved: number;
  /** Workspace checks skipped because they are turned off. */
  skipped: number;
  /** Workspaces, findings or resolve batches that failed. */
  failed: number;
}

export interface ChangeCheckDeps {
  now?: () => Date;
}

interface CaseRow {
  id: string;
  account_id: string;
  contact_id: string | null;
  ref_number: string | null;
}

interface OpenFindingRow {
  id: string;
  account_id: string;
  check_key: string;
  case_id: string;
  source_id: string;
  evidence: Record<string, unknown> | null;
}

type Db = SupabaseClient;

const uniq = <T>(xs: readonly T[]) => [...new Set(xs)];

function chunks<T>(xs: readonly T[], size = CHANGE_CHECK_PAGE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

const fail = (what: string, err: { message: string }) =>
  new Error(`${what}: ${err.message}`);

/** Every page of a newest-first query, up to CHANGE_CHECK_MAX_PAGES. */
async function pages<T>(
  what: string,
  page: (
    from: number,
    to: number
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < CHANGE_CHECK_MAX_PAGES; i++) {
    const from = i * CHANGE_CHECK_PAGE;
    const { data, error } = await page(from, from + CHANGE_CHECK_PAGE - 1);
    if (error) throw fail(`${what} not read`, error);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < CHANGE_CHECK_PAGE) break;
  }
  return out;
}

/** Rows of one workspace's table whose `column` is one of `ids`. */
async function byIds<T>(
  db: Db,
  table: string,
  columns: string,
  accountId: string,
  column: string,
  ids: readonly (string | number)[],
  extra?: { column: string; values: readonly string[] }
): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunks(uniq(ids))) {
    let q = db
      .from(table)
      .select(columns)
      .eq('account_id', accountId)
      .in(column, part);
    if (extra) q = q.in(extra.column, [...extra.values]);
    const { data, error } = await q;
    if (error) throw fail(`${table} not read`, error);
    out.push(...((data ?? []) as T[]));
  }
  // Tenancy: whatever came back, only this workspace's rows count.
  return out.filter(
    (r) => (r as { account_id?: string }).account_id === accountId
  );
}

/** One run's view of which checks each workspace has on. */
function switches(db: Db) {
  const cache = new Map<string, Promise<Set<ChangeCheckKey>>>();
  return (accountId: string): Promise<Set<ChangeCheckKey>> => {
    let on = cache.get(accountId);
    if (!on) {
      on = (async () => {
        const out = new Set<ChangeCheckKey>();
        for (const key of CHANGE_CHECK_KEYS) {
          const { data, error } = await db.rpc('change_check_enabled', {
            p_account_id: accountId,
            p_key: key,
          });
          if (error) throw fail('switch not read', error);
          if (data === true) out.add(key);
        }
        return out;
      })();
      cache.set(accountId, on);
    }
    return on;
  };
}

const loadCases = (db: Db, accountId: string, ids: readonly string[]) =>
  byIds<CaseRow>(
    db,
    'cases',
    'id, account_id, contact_id, ref_number',
    accountId,
    'id',
    ids
  );

const loadMissingDocs = (db: Db, accountId: string, caseIds: string[]) =>
  byIds<CaseDocumentRow>(
    db,
    'case_documents',
    'account_id, case_id, doc_key, status, updated_at',
    accountId,
    'case_id',
    caseIds,
    { column: 'status', values: MISSING_DOC_STATUSES }
  );

const loadOpenTasks = (db: Db, accountId: string, caseIds: string[]) =>
  byIds<CaseTaskRow>(
    db,
    'case_tasks',
    'id, account_id, case_id, status, created_at',
    accountId,
    'case_id',
    caseIds,
    { column: 'status', values: UNFINISHED_TASK_STATUSES }
  );

const loadStageDocSnapshots = (
  db: Db,
  accountId: string,
  historyIds: (string | number)[]
) =>
  byIds<StageDocsSnapshotRow>(
    db,
    'change_check_stage_docs',
    'history_id, account_id, case_id, doc_keys',
    accountId,
    'history_id',
    historyIds
  );

/** Cases per task-log read: each read pages through every row they have. */
const TASK_LOG_CASES = 20;

/**
 * Every status-log row of these cases' tasks up to `until` (the latest
 * move). All of a case's rows or none: a log cut short would judge a task
 * by an older status, so a read that reaches the page cap fails the
 * workspace's run (counted) rather than guess.
 */
async function loadTaskLog(
  db: Db,
  accountId: string,
  caseIds: string[],
  until: string
): Promise<CaseTaskStatusLogRow[]> {
  const out: CaseTaskStatusLogRow[] = [];
  for (const part of chunks(uniq(caseIds), TASK_LOG_CASES)) {
    const rows = await pages<CaseTaskStatusLogRow>(
      'case_task_status_log',
      (from, to) =>
        db
          .from('case_task_status_log')
          .select('id, account_id, case_id, task_id, to_status, changed_at')
          .eq('account_id', accountId)
          .in('case_id', part)
          .lte('changed_at', until)
          .order('id', { ascending: true })
          .range(from, to)
    );
    if (rows.length >= CHANGE_CHECK_PAGE * CHANGE_CHECK_MAX_PAGES) {
      throw new Error('case_task_status_log: too many rows to judge');
    }
    out.push(...rows);
  }
  // Tenancy: whatever came back, only this workspace's rows count.
  return out.filter((r) => r.account_id === accountId);
}

const loadCustomerDocs = (db: Db, accountId: string, ids: string[]) =>
  byIds<CustomerDocumentRow>(
    db,
    'customer_documents',
    'id, account_id, contact_id',
    accountId,
    'id',
    ids
  );

export async function runChangeChecks(
  db: Db,
  deps: ChangeCheckDeps = {}
): Promise<ChangeCheckSummary> {
  const now = (deps.now ?? (() => new Date()))();
  const summary: ChangeCheckSummary = {
    scanned: 0,
    found: 0,
    notified: 0,
    resolved: 0,
    skipped: 0,
    failed: 0,
  };
  const enabled = switches(db);

  try {
    await scan(db, now, enabled, summary);
  } catch (err) {
    summary.failed++;
    console.error(
      '[change-checks] changes not read:',
      err instanceof Error ? err.message : err
    );
  }
  try {
    await resolveCleared(db, now, enabled, summary);
  } catch (err) {
    summary.failed++;
    console.error(
      '[change-checks] open findings not read:',
      err instanceof Error ? err.message : err
    );
  }
  return summary;
}

// ---------- 1-3: find and ring ----------

async function scan(
  db: Db,
  now: Date,
  enabled: (accountId: string) => Promise<Set<ChangeCheckKey>>,
  summary: ChangeCheckSummary
): Promise<void> {
  const since = new Date(
    now.getTime() - CHANGE_CHECK_LOOKBACK_MS
  ).toISOString();
  const [moves, files] = await Promise.all([
    pages<StageChangeRow>('stage changes', (from, to) =>
      db
        .from('case_stage_history')
        .select(STAGE_COLUMNS)
        .gte('changed_at', since)
        .in('to_stage', [...CHECKED_STAGES])
        .order('changed_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to)
    ),
    pages<CaseFileRow>('case files', (from, to) =>
      db
        .from('case_document_files')
        .select(FILE_COLUMNS)
        .or(`registered_at.gte."${since}",passed_at.gte."${since}"`)
        .order('registered_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to)
    ),
  ]);
  summary.scanned += moves.length + files.length;

  const accounts = new Map<
    string,
    { moves: StageChangeRow[]; files: CaseFileRow[] }
  >();
  const of = (id: string) => {
    let a = accounts.get(id);
    if (!a) accounts.set(id, (a = { moves: [], files: [] }));
    return a;
  };
  for (const m of moves) of(m.account_id).moves.push(m);
  for (const f of files) of(f.account_id).files.push(f);

  for (const [accountId, rows] of accounts) {
    try {
      await scanAccount(db, accountId, rows, await enabled(accountId), summary);
    } catch (err) {
      summary.failed++;
      console.error(
        `[change-checks] account ${accountId}: not checked:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

async function scanAccount(
  db: Db,
  accountId: string,
  rows: { moves: StageChangeRow[]; files: CaseFileRow[] },
  on: Set<ChangeCheckKey>,
  summary: ChangeCheckSummary
): Promise<void> {
  const want = (key: ChangeCheckKey, has: boolean) => {
    if (has && !on.has(key)) summary.skipped++;
    return has && on.has(key);
  };
  const docsOn = want('case_stage_docs_missing', rows.moves.length > 0);
  const tasksOn = want('case_final_open_tasks', rows.moves.length > 0);
  const contactOn = want('case_file_wrong_contact', rows.files.length > 0);
  const expiredOn = want('case_file_expired_passed', rows.files.length > 0);

  const moveCaseIds = uniq(rows.moves.map((m) => m.case_id));
  const docMoves = rows.moves.filter((m) =>
    DOCS_REQUIRED_STAGES.includes(m.to_stage)
  );
  const finalMoves = rows.moves.filter((m) =>
    FINAL_STAGES.includes(m.to_stage)
  );
  // The latest final move: no log row after it can matter.
  const until = finalMoves.reduce<string | null>(
    (latest, m) =>
      latest === null || Date.parse(m.changed_at) > Date.parse(latest)
        ? m.changed_at
        : latest,
    null
  );
  const [docs, snapshots, taskLog, customerDocs] = await Promise.all([
    docsOn ? loadMissingDocs(db, accountId, moveCaseIds) : [],
    docsOn && docMoves.length > 0
      ? loadStageDocSnapshots(
          db,
          accountId,
          docMoves.map((m) => m.id)
        )
      : [],
    tasksOn && until !== null
      ? loadTaskLog(
          db,
          accountId,
          finalMoves.map((m) => m.case_id),
          until
        )
      : [],
    contactOn
      ? loadCustomerDocs(
          db,
          accountId,
          rows.files.flatMap((f) =>
            f.customer_document_id ? [f.customer_document_id] : []
          )
        )
      : [],
  ]);
  const cases = contactOn
    ? await loadCases(
        db,
        accountId,
        rows.files.map((f) => f.case_id)
      )
    : [];
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const docById = new Map(customerDocs.map((d) => [d.id, d]));

  const found: ChangeFinding[] = [];
  const push = (f: ChangeFinding | null) => {
    if (f) found.push(f);
  };
  for (const m of rows.moves) {
    if (docsOn) push(stageDocsMissing.check(m, docs, snapshots));
    if (tasksOn) push(finalOpenTasks.check(m, taskLog));
  }
  for (const f of rows.files) {
    if (contactOn) {
      push(
        fileWrongContact.check(
          f,
          caseById.get(f.case_id) ?? null,
          f.customer_document_id
            ? (docById.get(f.customer_document_id) ?? null)
            : null
        )
      );
    }
    if (expiredOn) push(fileExpiredPassed.check(f));
  }
  if (found.length === 0) return;

  // Already found by an earlier run: nothing to insert or ring.
  const seen = new Set(
    (
      await byIds<{
        check_key: string;
        source_table: string;
        source_id: string;
      }>(
        db,
        'change_check_findings',
        'account_id, check_key, source_table, source_id',
        accountId,
        'source_id',
        found.map((f) => f.sourceId)
      )
    ).map((r) => `${r.check_key}|${r.source_table}|${r.source_id}`)
  );
  const fresh = found.filter(
    (f) => !seen.has(`${f.checkKey}|${f.sourceTable}|${f.sourceId}`)
  );
  if (fresh.length === 0) return;

  // The reference number names the case in the bell.
  const missing = uniq(fresh.map((f) => f.caseId)).filter(
    (id) => !caseById.has(id)
  );
  if (missing.length > 0) {
    for (const c of await loadCases(db, accountId, missing)) {
      caseById.set(c.id, c);
    }
  }

  for (const f of fresh) {
    try {
      await record(db, f, caseById.get(f.caseId)?.ref_number ?? null, summary);
    } catch (err) {
      summary.failed++;
      console.error(
        `[change-checks] ${f.checkKey} ${f.sourceTable}/${f.sourceId} (account ${accountId}): not recorded:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

/**
 * Agent work (428): when an executed agent proposal produced the checked
 * row, the finding names it (ids and the agent's key only). The maker
 * stays the person who approved it: the row's own actor. A failed read
 * fails this finding (counted), so the next run finds it again with the
 * link rather than without it.
 */
async function agentEvidence(
  db: Db,
  f: ChangeFinding
): Promise<{ agent_proposal_id: string; agent: string } | null> {
  const { data, error } = await db
    .from('agent_proposals')
    .select('id, account_id, agent')
    .eq('account_id', f.accountId)
    .eq('status', 'executed')
    .eq('result_table', f.sourceTable)
    .eq('result_id', f.sourceId);
  if (error) throw fail('agent proposal not read', error);
  // Tenancy: whatever came back, only the finding's workspace counts.
  const hit = (
    (data ?? []) as Array<{
      id: string;
      account_id: string;
      agent: string;
    }>
  ).find((p) => p.account_id === f.accountId);
  return hit ? { agent_proposal_id: hit.id, agent: hit.agent } : null;
}

/** Insert one finding; ring its maker and checker only if the insert won. */
async function record(
  db: Db,
  f: ChangeFinding,
  caseRef: string | null,
  summary: ChangeCheckSummary
): Promise<void> {
  const { data: checker, error: checkerError } = await db.rpc(
    'change_check_checker',
    { p_case_id: f.caseId, p_maker: f.makerUserId }
  );
  if (checkerError) throw fail('checker not read', checkerError);
  const checkerUserId = typeof checker === 'string' ? checker : null;
  const evidence = { ...f.evidence, ...(await agentEvidence(db, f)) };

  const { data: inserted, error: insertError } = await db
    .from('change_check_findings')
    .insert({
      account_id: f.accountId,
      check_key: f.checkKey,
      case_id: f.caseId,
      source_table: f.sourceTable,
      source_id: f.sourceId,
      maker_user_id: f.makerUserId,
      checker_user_id: checkerUserId,
      evidence,
    })
    .select('id')
    .single();
  if (insertError) {
    // Another run (or process) found it first: it rang, not this one.
    if (insertError.code === '23505') return;
    throw fail('finding not saved', insertError);
  }
  const findingId = (inserted as { id: string }).id;
  summary.found++;

  const people = uniq(
    [f.makerUserId, checkerUserId].filter((u): u is string => !!u)
  );
  const live = new Set<string>();
  if (people.length > 0) {
    const { data, error } = await db
      .from('profiles')
      .select('user_id')
      .eq('account_id', f.accountId)
      .in('user_id', people)
      .is('deactivated_at', null)
      .neq('account_role', 'bank_guest');
    if (error) {
      await giveBack(db, findingId, error);
      throw fail('people not read', error);
    }
    for (const p of (data ?? []) as Array<{ user_id: string }>) {
      live.add(p.user_id);
    }
  }
  const makerTold = !!f.makerUserId && live.has(f.makerUserId);
  const checkerTold =
    !!checkerUserId &&
    checkerUserId !== f.makerUserId &&
    live.has(checkerUserId);

  const meta = {
    case_id: f.caseId,
    finding_id: findingId,
    check_key: f.checkKey,
  };
  const bells = [
    ...(makerTold ? [{ user: f.makerUserId!, role: 'maker' as const }] : []),
    ...(checkerTold
      ? [{ user: checkerUserId!, role: 'checker' as const }]
      : []),
  ].map(({ user, role }) => {
    const words = changeCheckBell(
      f,
      role,
      caseRef,
      role === 'maker' ? checkerTold : makerTold
    );
    return {
      account_id: f.accountId,
      user_id: user,
      type: CHANGE_CHECK_BELL_TYPE,
      conversation_id: null,
      contact_id: null,
      actor_user_id: null,
      title: words.title,
      body: words.body,
      meta,
    };
  });
  if (bells.length === 0) return;

  const { error: bellError } = await db.from('notifications').insert(bells);
  if (bellError) {
    await giveBack(db, findingId, bellError);
    throw fail('bells not saved', bellError);
  }
  summary.notified += bells.length;
}

/**
 * A step the database refused (its error carries a code) wrote nothing:
 * delete the finding so the next run finds it again. One with no code
 * (network, timeout) may have committed: keep the finding.
 */
async function giveBack(
  db: Db,
  findingId: string,
  err: { code?: string }
): Promise<void> {
  if (typeof err.code !== 'string' || err.code === '') return;
  await db.from('change_check_findings').delete().eq('id', findingId);
}

// ---------- 4: resolve what has cleared ----------

async function resolveCleared(
  db: Db,
  now: Date,
  enabled: (accountId: string) => Promise<Set<ChangeCheckKey>>,
  summary: ChangeCheckSummary
): Promise<void> {
  const open = await pages<OpenFindingRow>('open findings', (from, to) =>
    db
      .from('change_check_findings')
      .select('id, account_id, check_key, case_id, source_id, evidence')
      .eq('status', 'open')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to)
  );
  const accounts = new Map<string, OpenFindingRow[]>();
  for (const f of open) {
    const list = accounts.get(f.account_id);
    if (list) list.push(f);
    else accounts.set(f.account_id, [f]);
  }

  for (const [accountId, findings] of accounts) {
    try {
      const cleared = await clearedIn(
        db,
        accountId,
        findings,
        await enabled(accountId)
      );
      for (const part of chunks(cleared)) {
        const { data, error } = await db
          .from('change_check_findings')
          .update({ status: 'resolved', resolved_at: now.toISOString() })
          .eq('account_id', accountId)
          .eq('status', 'open')
          .in('id', part)
          .select('id');
        if (error) throw fail('findings not resolved', error);
        summary.resolved += ((data ?? []) as unknown[]).length;
      }
    } catch (err) {
      summary.failed++;
      console.error(
        `[change-checks] account ${accountId}: findings not re-checked:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

/** The ids of a workspace's open findings whose problem is gone. */
async function clearedIn(
  db: Db,
  accountId: string,
  findings: OpenFindingRow[],
  on: Set<ChangeCheckKey>
): Promise<string[]> {
  const ofKey = (key: ChangeCheckKey) =>
    on.has(key) ? findings.filter((f) => f.check_key === key) : [];
  const docsF = ofKey('case_stage_docs_missing');
  const tasksF = ofKey('case_final_open_tasks');
  const contactF = ofKey('case_file_wrong_contact');
  const expiredF = ofKey('case_file_expired_passed');
  const fileIds = [...contactF, ...expiredF].map((f) => f.source_id);

  const [docs, tasks, files] = await Promise.all([
    docsF.length
      ? loadMissingDocs(
          db,
          accountId,
          docsF.map((f) => f.case_id)
        )
      : [],
    tasksF.length
      ? loadOpenTasks(
          db,
          accountId,
          tasksF.map((f) => f.case_id)
        )
      : [],
    fileIds.length
      ? byIds<CaseFileRow>(
          db,
          'case_document_files',
          FILE_COLUMNS,
          accountId,
          'id',
          fileIds
        )
      : [],
  ]);
  const fileById = new Map(files.map((f) => [f.id, f]));
  const contactFiles = contactF.flatMap((f) => {
    const file = fileById.get(f.source_id);
    return file ? [file] : [];
  });
  const [cases, customerDocs] = await Promise.all([
    contactFiles.length
      ? loadCases(
          db,
          accountId,
          contactFiles.map((f) => f.case_id)
        )
      : [],
    contactFiles.length
      ? loadCustomerDocs(
          db,
          accountId,
          contactFiles.flatMap((f) =>
            f.customer_document_id ? [f.customer_document_id] : []
          )
        )
      : [],
  ]);
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const docById = new Map(customerDocs.map((d) => [d.id, d]));

  const asFinding = (f: OpenFindingRow) => ({
    accountId,
    caseId: f.case_id,
    evidence: f.evidence,
  });
  const cleared: string[] = [];
  for (const f of docsF) {
    if (!stageDocsMissing.stillFails(asFinding(f), docs)) cleared.push(f.id);
  }
  for (const f of tasksF) {
    if (!finalOpenTasks.stillFails(asFinding(f), tasks)) cleared.push(f.id);
  }
  for (const f of contactF) {
    const file = fileById.get(f.source_id) ?? null;
    const still = fileWrongContact.stillFails(
      file,
      file ? (caseById.get(file.case_id) ?? null) : null,
      file?.customer_document_id
        ? (docById.get(file.customer_document_id) ?? null)
        : null
    );
    if (!still) cleared.push(f.id);
  }
  for (const f of expiredF) {
    if (!fileExpiredPassed.stillFails(fileById.get(f.source_id) ?? null)) {
      cleared.push(f.id);
    }
  }
  return cleared;
}
