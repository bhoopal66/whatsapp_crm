import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runChangeChecks } from './runner';

// ---------- an in-memory stand-in for the service-role client ----------

type Row = Record<string, unknown>;
type Err = { message: string; code?: string };

class FakeDb {
  tables: Record<string, Row[]> = {};
  /** Answers per rpc; `change_check_enabled` defaults to on. */
  off = new Set<string>();
  checker: (caseId: string, maker: string | null) => string | null = () => null;
  /** An error a table's next insert / select meets. */
  insertError: Record<string, Err | undefined> = {};
  selectError: Record<string, Err | undefined> = {};
  private seq = 0;

  get client(): SupabaseClient {
    return this as unknown as SupabaseClient;
  }

  rows(table: string): Row[] {
    return (this.tables[table] ??= []);
  }

  async rpc(fn: string, args: Row) {
    if (fn === 'change_check_enabled') {
      return {
        data: !this.off.has(`${args.p_account_id}:${args.p_key}`),
        error: null,
      };
    }
    if (fn === 'change_check_checker') {
      return {
        data: this.checker(
          args.p_case_id as string,
          args.p_maker as string | null
        ),
        error: null,
      };
    }
    throw new Error(`unscripted rpc ${fn}`);
  }

  from(table: string) {
    const filters: ((r: Row) => boolean)[] = [];
    let range: [number, number] | null = null;
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Row[] = [];
    let patch: Row = {};
    let single = false;
    const run = async (): Promise<{ data: unknown; error: Err | null }> => {
      const rows = this.rows(table);
      const match = (r: Row) => filters.every((f) => f(r));
      if (op === 'insert') {
        const err = this.insertError[table];
        if (err) {
          this.insertError[table] = undefined;
          return { data: null, error: err };
        }
        const made: Row[] = [];
        for (const p of payload) {
          if (
            table === 'change_check_findings' &&
            rows.some((r) =>
              ['account_id', 'check_key', 'source_table', 'source_id'].every(
                (k) => r[k] === p[k]
              )
            )
          ) {
            return { data: null, error: { message: 'dup', code: '23505' } };
          }
          const row = {
            id: `${table}-${++this.seq}`,
            status: 'open',
            created_at: new Date().toISOString(),
            ...p,
          };
          rows.push(row);
          made.push(row);
        }
        return { data: single ? made[0] : made, error: null };
      }
      if (op === 'update') {
        const hit = rows.filter(match);
        for (const r of hit) Object.assign(r, patch);
        return { data: hit, error: null };
      }
      if (op === 'delete') {
        this.tables[table] = rows.filter((r) => !match(r));
        return { data: null, error: null };
      }
      const err = this.selectError[table];
      if (err) return { data: null, error: err };
      const hit = rows.filter(match);
      return {
        data: range ? hit.slice(range[0], range[1] + 1) : hit,
        error: null,
      };
    };
    const b = {
      select: () => b,
      insert: (v: Row | Row[]) => (
        (op = 'insert'),
        (payload = Array.isArray(v) ? v : [v]),
        b
      ),
      update: (v: Row) => ((op = 'update'), (patch = v), b),
      delete: () => ((op = 'delete'), b),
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
      gte: (k: string, v: string) => (
        filters.push((r) => String(r[k]) >= v),
        b
      ),
      lte: (k: string, v: string) => (
        filters.push((r) => String(r[k]) <= v),
        b
      ),
      // The window is tested live (G3); here every file is recent.
      or: () => b,
      order: () => b,
      range: (from: number, to: number) => ((range = [from, to]), b),
      single: () => ((single = true), run()),
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
        run().then(ok, ko),
    };
    return b;
  }
}

// ---------- fixture ----------

const NOW = new Date('2026-12-13T10:00:00Z');
const A = 'acc-a';
const B = 'acc-b';
const CASE = 'case-1';
const MAKER = 'u-maker';
const CHECKER = 'u-checker';

function seeded(): FakeDb {
  const db = new FakeDb();
  db.checker = (_c, maker) => (maker === CHECKER ? null : CHECKER);
  db.tables = {
    case_stage_history: [
      {
        id: 7,
        account_id: A,
        case_id: CASE,
        to_stage: 'Approved',
        actor_id: MAKER,
        changed_at: '2026-12-13T09:00:00Z',
      },
    ],
    case_documents: [
      {
        account_id: A,
        case_id: CASE,
        doc_key: 'salary_certificate',
        status: 'requested',
        updated_at: '2026-12-13T08:00:00Z',
      },
    ],
    case_tasks: [],
    case_document_files: [],
    customer_documents: [],
    cases: [{ id: CASE, account_id: A, contact_id: 'c-1', ref_number: 'R-1' }],
    profiles: [
      {
        user_id: MAKER,
        account_id: A,
        deactivated_at: null,
        account_role: 'agent',
      },
      {
        user_id: CHECKER,
        account_id: A,
        deactivated_at: null,
        account_role: 'team_leader',
      },
    ],
    change_check_findings: [],
    notifications: [],
  };
  return db;
}

const bells = (db: FakeDb) => db.rows('notifications');
const findings = (db: FakeDb) => db.rows('change_check_findings');

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

const run = (db: FakeDb) => runChangeChecks(db.client, { now: () => NOW });

describe('runChangeChecks', () => {
  it('records one finding and rings the maker and the checker once', async () => {
    const db = seeded();
    const out = await run(db);
    expect(out).toMatchObject({ scanned: 1, found: 1, notified: 2, failed: 0 });
    expect(findings(db)).toHaveLength(1);
    const f = findings(db)[0];
    expect(f).toMatchObject({
      account_id: A,
      check_key: 'case_stage_docs_missing',
      case_id: CASE,
      source_table: 'case_stage_history',
      source_id: '7',
      maker_user_id: MAKER,
      checker_user_id: CHECKER,
    });
    expect(
      bells(db)
        .map((b) => b.user_id)
        .sort()
    ).toEqual([CHECKER, MAKER]);
    for (const b of bells(db)) {
      expect(b).toMatchObject({
        account_id: A,
        type: 'change_check_failed',
        conversation_id: null,
        contact_id: null,
      });
      expect(b.meta).toEqual({
        case_id: CASE,
        finding_id: f.id,
        check_key: 'case_stage_docs_missing',
      });
      expect(String(b.body)).toContain('R-1');
    }

    // A second run finds the same change again and rings nobody.
    const again = await run(db);
    expect(again).toMatchObject({ found: 0, notified: 0, failed: 0 });
    expect(findings(db)).toHaveLength(1);
    expect(bells(db)).toHaveLength(2);
  });

  it('rings nobody when another run won the insert', async () => {
    const db = seeded();
    db.insertError.change_check_findings = { message: 'dup', code: '23505' };
    const out = await run(db);
    expect(out).toMatchObject({ found: 0, notified: 0, failed: 0 });
    expect(bells(db)).toHaveLength(0);
  });

  it('skips a check the workspace turned off', async () => {
    const db = seeded();
    db.off.add(`${A}:case_stage_docs_missing`);
    const out = await run(db);
    expect(out).toMatchObject({ found: 0, skipped: 1 });
    expect(findings(db)).toHaveLength(0);
  });

  it('rings only the checker for a change no person made', async () => {
    const db = seeded();
    db.rows('case_stage_history')[0].actor_id = null;
    await run(db);
    expect(findings(db)[0].maker_user_id).toBeNull();
    expect(bells(db).map((b) => b.user_id)).toEqual([CHECKER]);
    expect(String(bells(db)[0].body)).not.toContain('was told too');
  });

  it('never rings a deactivated person or a bank guest', async () => {
    const db = seeded();
    db.rows('profiles')[1].deactivated_at = '2026-12-01T00:00:00Z';
    await run(db);
    expect(bells(db).map((b) => b.user_id)).toEqual([MAKER]);
    expect(String(bells(db)[0].body)).not.toContain('was told too');

    const guest = seeded();
    guest.rows('profiles')[0].account_role = 'bank_guest';
    await run(guest);
    expect(bells(guest).map((b) => b.user_id)).toEqual([CHECKER]);
  });

  it("only counts a person of the finding's own workspace", async () => {
    const db = seeded();
    db.rows('profiles')[1].account_id = B;
    await run(db);
    expect(bells(db).map((b) => b.user_id)).toEqual([MAKER]);
  });

  it('rings one person once when the checker is the maker', async () => {
    const db = seeded();
    db.checker = () => MAKER;
    await run(db);
    expect(bells(db).map((b) => b.user_id)).toEqual([MAKER]);
  });

  it('gives a finding back when its bells were refused', async () => {
    const db = seeded();
    db.insertError.notifications = { message: 'refused', code: '23514' };
    const out = await run(db);
    expect(out).toMatchObject({ found: 1, notified: 0, failed: 1 });
    expect(findings(db)).toHaveLength(0);
    // The next run finds it again and rings.
    const again = await run(db);
    expect(again).toMatchObject({ found: 1, notified: 2, failed: 0 });
  });

  it('keeps a finding whose bell answer was lost (no code)', async () => {
    const db = seeded();
    db.insertError.notifications = { message: 'fetch failed' };
    const out = await run(db);
    expect(out).toMatchObject({ found: 1, failed: 1 });
    expect(findings(db)).toHaveLength(1);
    expect((await run(db)).notified).toBe(0);
  });

  it("never reads another workspace's rows for a case", async () => {
    const db = seeded();
    // The only missing document is another workspace's row.
    db.rows('case_documents')[0].account_id = B;
    const out = await run(db);
    expect(out).toMatchObject({ found: 0, failed: 0 });
  });

  it("judges documents by the move's own record, not updated_at", async () => {
    const db = seeded();
    // Re-requested after the move: updated_at alone would hide it.
    db.rows('case_documents')[0].updated_at = '2026-12-13T09:30:00Z';
    expect((await run(db)).found).toBe(0);

    const withRecord = seeded();
    withRecord.rows('case_documents')[0].updated_at = '2026-12-13T09:30:00Z';
    withRecord.tables.change_check_stage_docs = [
      {
        history_id: 7,
        account_id: A,
        case_id: CASE,
        doc_keys: ['salary_certificate'],
      },
    ];
    const out = await run(withRecord);
    expect(out).toMatchObject({ found: 1, failed: 0 });
    expect(findings(withRecord)[0].evidence).toEqual({
      to_stage: 'Approved',
      doc_count: 1,
      doc_keys: ['salary_certificate'],
    });

    // Another workspace's record for the same id is never read.
    const foreign = seeded();
    foreign.rows('case_documents')[0].updated_at = '2026-12-13T09:30:00Z';
    foreign.tables.change_check_stage_docs = [
      {
        history_id: 7,
        account_id: B,
        case_id: CASE,
        doc_keys: ['salary_certificate'],
      },
    ];
    expect((await run(foreign)).found).toBe(0);
  });

  it('judges tasks by their status at the move, from the status log', async () => {
    const db = seeded();
    db.rows('case_stage_history')[0].to_stage = 'Funded';
    db.tables.case_documents = [];
    db.tables.case_tasks = [
      // Done at the move, reopened since: not the maker's.
      {
        id: 't1',
        account_id: A,
        case_id: CASE,
        status: 'open',
        created_at: '2026-12-13T08:00:00Z',
      },
      // Open at the move, done since: found, then cleared by the re-check.
      {
        id: 't2',
        account_id: A,
        case_id: CASE,
        status: 'done',
        created_at: '2026-12-13T08:00:00Z',
      },
    ];
    const log = (
      id: number,
      task: string,
      to: string,
      at: string,
      account = A
    ) => ({
      id,
      account_id: account,
      case_id: CASE,
      task_id: task,
      to_status: to,
      changed_at: at,
    });
    db.tables.case_task_status_log = [
      log(1, 't1', 'open', '2026-12-13T08:00:00Z'),
      log(2, 't1', 'done', '2026-12-13T08:30:00Z'),
      log(3, 't2', 'open', '2026-12-13T08:00:00Z'),
      log(4, 't3', 'open', '2026-12-13T08:00:00Z', B),
      log(5, 't1', 'open', '2026-12-13T09:30:00Z'),
      log(6, 't2', 'done', '2026-12-13T09:40:00Z'),
    ];
    const out = await run(db);
    expect(out).toMatchObject({ found: 1, resolved: 1, failed: 0 });
    expect(findings(db)[0]).toMatchObject({
      check_key: 'case_final_open_tasks',
      evidence: { to_stage: 'Funded', task_count: 1, task_ids: ['t2'] },
      status: 'resolved',
    });
  });

  it('finds a file of another customer; the maker registered it', async () => {
    const db = seeded();
    db.tables.case_stage_history = [];
    db.rows('customer_documents').push({
      id: 'cd-1',
      account_id: A,
      contact_id: 'c-2',
    });
    db.rows('case_document_files').push({
      id: 'file-1',
      account_id: A,
      case_id: CASE,
      customer_document_id: 'cd-1',
      doc_key: 'passport',
      status: 'passed',
      expires_on: '2026-12-01',
      passed_at: '2026-12-13T08:00:00Z',
      classified_by: CHECKER,
      registered_by: MAKER,
    });
    const out = await run(db);
    expect(out).toMatchObject({ found: 2, failed: 0 });
    const byKey = Object.fromEntries(findings(db).map((f) => [f.check_key, f]));
    expect(byKey.case_file_wrong_contact).toMatchObject({
      source_table: 'case_document_files',
      source_id: 'file-1',
      maker_user_id: MAKER,
      evidence: {
        file_id: 'file-1',
        doc_key: 'passport',
        case_contact_id: 'c-1',
        document_contact_id: 'c-2',
      },
    });
    // Classified by the checker: they are its maker, and no one checks
    // them here (the fake's checker is never the maker).
    expect(byKey.case_file_expired_passed).toMatchObject({
      maker_user_id: CHECKER,
      checker_user_id: null,
    });
  });

  it('resolves a finding once its problem has cleared, and only then', async () => {
    const db = seeded();
    await run(db);
    expect((await run(db)).resolved).toBe(0);
    expect(findings(db)[0].status).toBe('open');

    db.rows('case_documents')[0].status = 'received';
    const out = await run(db);
    expect(out.resolved).toBe(1);
    expect(findings(db)[0]).toMatchObject({
      status: 'resolved',
      resolved_at: NOW.toISOString(),
    });
  });

  it('leaves a finding of a check turned off as it is', async () => {
    const db = seeded();
    await run(db);
    db.rows('case_documents')[0].status = 'received';
    db.off.add(`${A}:case_stage_docs_missing`);
    expect((await run(db)).resolved).toBe(0);
    expect(findings(db)[0].status).toBe('open');
  });

  it('never throws: a failed read is counted', async () => {
    const db = seeded();
    db.selectError.case_stage_history = { message: 'down' };
    db.selectError.change_check_findings = { message: 'down' };
    const out = await run(db);
    expect(out.failed).toBe(2);
    expect(out.found).toBe(0);
  });

  it('names the executed agent proposal that made the change; the maker stays the approver', async () => {
    const db = seeded();
    db.tables.agent_proposals = [
      // Not executed, another workspace's, another row: none counts.
      {
        id: 'p-failed',
        account_id: A,
        agent: 'case_agent',
        status: 'failed',
        result_table: 'case_stage_history',
        result_id: '7',
      },
      {
        id: 'p-other',
        account_id: B,
        agent: 'case_agent',
        status: 'executed',
        result_table: 'case_stage_history',
        result_id: '7',
      },
      {
        id: 'p-note',
        account_id: A,
        agent: 'case_agent',
        status: 'executed',
        result_table: 'case_notes',
        result_id: '7',
      },
    ];
    await run(db);
    expect(findings(db)[0].evidence).not.toHaveProperty('agent_proposal_id');
    expect(findings(db)[0].evidence).not.toHaveProperty('agent');

    const agent = seeded();
    agent.tables.agent_proposals = [
      {
        id: 'p-1',
        account_id: A,
        agent: 'case_agent',
        status: 'executed',
        result_table: 'case_stage_history',
        result_id: '7',
      },
    ];
    const out = await run(agent);
    expect(out).toMatchObject({ found: 1, failed: 0 });
    const f = findings(agent)[0];
    expect(f.maker_user_id).toBe(MAKER);
    expect(f.evidence).toMatchObject({
      agent_proposal_id: 'p-1',
      agent: 'case_agent',
    });
    // The rule's own evidence is kept.
    expect(f.evidence).toHaveProperty('doc_keys');
  });

  it('records no finding without the agent link when that read fails, and finds it next run', async () => {
    const db = seeded();
    db.selectError.agent_proposals = { message: 'down' };
    const out = await run(db);
    expect(out).toMatchObject({ found: 0, failed: 1 });
    expect(findings(db)).toHaveLength(0);
    db.selectError.agent_proposals = undefined;
    expect(await run(db)).toMatchObject({ found: 1, failed: 0 });
  });
});
