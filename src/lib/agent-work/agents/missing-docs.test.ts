import { describe, expect, it } from 'vitest';

import { actionHash } from '@/lib/assist/canonical';

import { MAX_OPEN_PER_CASE } from './keys';
import {
  missingDocReason,
  missingDocTitle,
  planMissingDocs,
  type MissingDocsInput,
} from './missing-docs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const K1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const K2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const FOUND = '2026-12-14T08:00:00.000Z';

const finding = (caseId: string, keys: string[], at = FOUND) => ({
  id: `f-${caseId}-${at}`,
  case_id: caseId,
  created_at: at,
  evidence: { to_stage: 'Approved', doc_count: keys.length, doc_keys: keys },
});

const base = (over: Partial<MissingDocsInput> = {}): MissingDocsInput => ({
  accountId: A,
  cases: [
    { id: K1, account_id: A, closed_at: null },
    { id: K2, account_id: A, closed_at: null },
  ],
  withdrawals: [],
  proposals: [],
  findings: [finding(K1, ['passport', 'salary_letter'])],
  docs: [
    { case_id: K1, doc_key: 'passport', status: 'requested' },
    { case_id: K1, doc_key: 'salary_letter', status: 'rejected' },
  ],
  labels: [
    { case_id: K1, doc_key: 'passport', label: 'Passport copy' },
    { case_id: K1, doc_key: 'salary_letter', label: 'Salary letter' },
  ],
  openTasks: [],
  deskDocTasks: [],
  ...over,
});

const hashOf = (caseId: string, title: string) =>
  actionHash('case_task_create', { caseId, title });

describe('planMissingDocs', () => {
  it('proposes one internal task per missing document, with a fixed reason', () => {
    const out = planMissingDocs(base());
    expect(out).toEqual([
      {
        agent: 'missing_docs',
        caseId: K1,
        tool: 'case_task_create',
        args: { caseId: K1, title: 'Collect Passport copy' },
        hash: hashOf(K1, 'Collect Passport copy'),
        reason:
          'The case moved to Approved while this checklist document was still missing: Passport copy.',
      },
      expect.objectContaining({
        args: { caseId: K1, title: 'Collect Salary letter' },
      }),
    ]);
  });

  it('skips a document received since the finding', () => {
    const out = planMissingDocs(
      base({
        docs: [
          { case_id: K1, doc_key: 'passport', status: 'received' },
          { case_id: K1, doc_key: 'salary_letter', status: 'rejected' },
        ],
      })
    );
    expect(out.map((p) => p.args.title)).toEqual(['Collect Salary letter']);
  });

  it('falls back to the doc key in words with no checklist label', () => {
    const out = planMissingDocs(base({ labels: [] }));
    expect(out.map((p) => p.args.title)).toEqual([
      'Collect passport',
      'Collect salary letter',
    ]);
  });

  it('skips a key with an unfinished case task of that title', () => {
    const out = planMissingDocs(
      base({ openTasks: [{ case_id: K1, title: 'Collect Passport copy' }] })
    );
    expect(out.map((p) => p.args.title)).toEqual(['Collect Salary letter']);
  });

  it('skips a key the desk already has an open document task for', () => {
    const out = planMissingDocs(
      base({ deskDocTasks: [{ case_id: K1, doc_key: 'salary_letter' }] })
    );
    expect(out.map((p) => p.args.title)).toEqual(['Collect Passport copy']);
  });

  it('never touches a closed case', () => {
    const out = planMissingDocs(
      base({
        cases: [{ id: K1, account_id: A, closed_at: '2026-12-14T09:00:00Z' }],
      })
    );
    expect(out).toEqual([]);
  });

  it.each([
    'interview',
    'feedback',
    'awaiting_leader',
    'approved',
    'submitted',
  ])('never touches a case with a live withdrawal request (%s)', (state) => {
    const out = planMissingDocs(
      base({ withdrawals: [{ case_id: K1, state }] })
    );
    expect(out).toEqual([]);
  });

  it('does touch a case whose withdrawal ended', () => {
    for (const state of ['rejected', 'cancelled', 'applied']) {
      const out = planMissingDocs(
        base({ withdrawals: [{ case_id: K1, state }] })
      );
      expect(out).toHaveLength(2);
    }
  });

  it("never plans for another workspace's case", () => {
    const out = planMissingDocs(
      base({ cases: [{ id: K1, account_id: B, closed_at: null }] })
    );
    expect(out).toEqual([]);
  });

  it('skips an action the agent already has open on the case', () => {
    const out = planMissingDocs(
      base({
        proposals: [
          {
            case_id: K1,
            agent: 'missing_docs',
            action_hash: hashOf(K1, 'Collect Passport copy'),
            status: 'proposed',
            // Open, so it blocks however old it is.
            created_at: '2026-12-01T00:00:00Z',
          },
        ],
      })
    );
    expect(out.map((p) => p.args.title)).toEqual(['Collect Salary letter']);
  });

  it('proposes a key once per finding: a rejection since the finding blocks it, an older one does not', () => {
    const rejected = (created_at: string) => ({
      case_id: K1,
      agent: 'missing_docs',
      action_hash: hashOf(K1, 'Collect Passport copy'),
      status: 'rejected',
      created_at,
    });
    expect(
      planMissingDocs(
        base({ proposals: [rejected('2026-12-14T08:05:00Z')] })
      ).map((p) => p.args.title)
    ).toEqual(['Collect Salary letter']);
    expect(
      planMissingDocs(base({ proposals: [rejected('2026-12-10T00:00:00Z')] }))
    ).toHaveLength(2);
  });

  it("ignores another agent's proposals", () => {
    const out = planMissingDocs(
      base({
        proposals: [
          {
            case_id: K1,
            agent: 'sla_risk',
            action_hash: hashOf(K1, 'Collect Passport copy'),
            status: 'proposed',
            created_at: FOUND,
          },
        ],
      })
    );
    expect(out).toHaveLength(2);
  });

  it(`holds at most ${MAX_OPEN_PER_CASE} open proposals per case, counting what is open`, () => {
    const keys = ['a1', 'a2', 'a3', 'a4', 'a5'];
    const docs = keys.map((k) => ({
      case_id: K1,
      doc_key: k,
      status: 'requested',
    }));
    const all = planMissingDocs(
      base({ findings: [finding(K1, keys)], docs, labels: [] })
    );
    expect(all).toHaveLength(MAX_OPEN_PER_CASE);
    const one = planMissingDocs(
      base({
        findings: [finding(K1, keys)],
        docs,
        labels: [],
        proposals: [
          {
            case_id: K1,
            agent: 'missing_docs',
            action_hash: 'f'.repeat(64),
            status: 'approved',
            created_at: FOUND,
          },
          {
            case_id: K1,
            agent: 'missing_docs',
            action_hash: 'e'.repeat(64),
            status: 'running',
            created_at: FOUND,
          },
          // Settled: not counted.
          {
            case_id: K1,
            agent: 'missing_docs',
            action_hash: 'd'.repeat(64),
            status: 'executed',
            created_at: FOUND,
          },
        ],
      })
    );
    expect(one.map((p) => p.args.title)).toEqual(['Collect a1']);
  });

  it('plans one action once when two findings name the same key', () => {
    const out = planMissingDocs(
      base({
        findings: [
          finding(K1, ['passport']),
          finding(K1, ['passport'], '2026-12-14T09:00:00.000Z'),
        ],
      })
    );
    expect(out).toHaveLength(1);
  });

  it('skips a finding whose evidence is not 427’s shape', () => {
    const out = planMissingDocs(
      base({
        findings: [
          { id: 'x', case_id: K1, created_at: FOUND, evidence: null },
          {
            id: 'y',
            case_id: K1,
            created_at: FOUND,
            evidence: { doc_keys: ['passport'] },
          },
        ],
      })
    );
    expect(out).toEqual([]);
  });

  it('keeps the title and reason within their limits', () => {
    const long = 'L'.repeat(300);
    expect([...missingDocTitle(long)]).toHaveLength(120);
    expect([...missingDocReason('Approved', long)].length).toBeLessThanOrEqual(
      280
    );
  });
});
