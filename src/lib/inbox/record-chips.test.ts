import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

// The browser client: each `from(table)` answers what the test set, and
// records the filters it was given.
const db = vi.hoisted(() => {
  const calls: { table: string; ops: [string, unknown[]][] }[] = [];
  const answers: Record<string, { data: unknown; error: unknown }> = {};
  const from = (table: string) => {
    const call = { table, ops: [] as [string, unknown[]][] };
    calls.push(call);
    const q: Record<string, unknown> = {};
    for (const op of ['select', 'in', 'is', 'not', 'eq'])
      q[op] = (...args: unknown[]) => {
        call.ops.push([op, args]);
        return q;
      };
    q.then = (f: (v: unknown) => unknown) =>
      Promise.resolve(answers[table] ?? { data: [], error: null }).then(f);
    return q;
  };
  return { calls, answers, from };
});
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ from: db.from }),
}));

import {
  BANK_QUERY_STAGE,
  caseHref,
  caseNextAction,
  fetchContactRecords,
  groupRecords,
  missingDocCount,
  primaryRecord,
} from './record-chips';

const NOW = new Date('2026-12-16T12:00:00Z');
const NO_FLAGS = { timers: [], received: [], requirements: [] };

const caseRow = (over: Record<string, unknown> = {}) => ({
  id: 'k1',
  contact_id: 'c1',
  case_number: 'TC-26-04271-RAK',
  ref_number: 'SUB-26-00012',
  bank_code: 'RAK',
  product: 'Business account',
  stage: 'Bank review',
  opened_at: '2026-12-01T00:00:00Z',
  ...over,
});
const dealRow = (over: Record<string, unknown> = {}) => ({
  id: 'd1',
  contact_id: 'c1',
  title: 'Business account',
  status: 'open',
  created_at: '2026-11-01T00:00:00Z',
  stage: { name: 'Qualified' },
  ...over,
});
const REQS = [
  { bank_code: 'RAK', product: ' business ACCOUNT ', doc_key: 'trade_licence' },
  { bank_code: 'RAK', product: 'Business account', doc_key: 'moa' },
  { bank_code: 'RAK', product: 'Loan', doc_key: 'salary_certificate' },
  { bank_code: 'ENBD', product: 'Business account', doc_key: 'passport' },
];

beforeEach(() => {
  db.calls.length = 0;
  for (const k of Object.keys(db.answers)) delete db.answers[k];
});

describe('caseNextAction (the cases list flags, most pressing first)', () => {
  const facts = (over = {}) => ({
    stage: 'Bank review',
    timers: [],
    missingDocs: 0,
    ...over,
  });

  it('puts a bank query, then documents, then a waiting customer, then overdue', () => {
    const all = facts({
      stage: BANK_QUERY_STAGE,
      missingDocs: 2,
      timers: [
        { timer: 'customer_reply', dueAt: null },
        { timer: 'first_response', dueAt: '2026-12-15T00:00:00Z' },
      ],
    });
    expect(caseNextAction(all, NOW)).toEqual({ kind: 'bank_query' });
    expect(caseNextAction({ ...all, stage: 'Bank review' }, NOW)).toEqual({
      kind: 'documents',
      missing: 2,
    });
    expect(
      caseNextAction({ ...all, stage: 'Bank review', missingDocs: 0 }, NOW)
    ).toEqual({ kind: 'customer_waiting' });
    expect(
      caseNextAction(
        facts({
          timers: [{ timer: 'first_response', dueAt: '2026-12-16T12:00:00Z' }],
        }),
        NOW
      )
    ).toEqual({ kind: 'overdue' });
  });

  it('has nothing pressing for a quiet case or a timer not yet due', () => {
    expect(caseNextAction(facts(), NOW)).toBeNull();
    expect(
      caseNextAction(
        facts({
          timers: [{ timer: 'first_response', dueAt: '2026-12-17T00:00:00Z' }],
        }),
        NOW
      )
    ).toBeNull();
  });
});

describe('missingDocCount', () => {
  const reqs = REQS.map((r) => ({
    bankCode: r.bank_code,
    product: r.product,
    docKey: r.doc_key,
  }));

  it("counts the bank and product's requirements not received", () => {
    expect(missingDocCount(reqs, 'RAK', 'Business Account', new Set())).toBe(2);
    expect(
      missingDocCount(reqs, 'RAK', 'business account', new Set(['moa']))
    ).toBe(1);
    expect(missingDocCount(reqs, 'RAK', 'Loan', new Set())).toBe(1);
    expect(missingDocCount(reqs, null, 'Business account', new Set())).toBe(0);
    // 185 compares lower(btrim(product)): a NULL product matches nothing,
    // not even a requirement whose product is blank.
    expect(
      missingDocCount(
        [{ bankCode: 'RAK', product: '', docKey: 'trade_licence' }],
        'RAK',
        null,
        new Set()
      )
    ).toBe(0);
  });
});

describe('groupRecords', () => {
  it('gives every contact asked for an entry, most pressing case first', () => {
    const map = groupRecords(
      ['c1', 'c2'],
      [
        caseRow(),
        caseRow({ id: 'k2', case_number: null, stage: BANK_QUERY_STAGE }),
      ],
      [dealRow(), dealRow({ id: 'd2', contact_id: 'c9' })],
      {
        timers: [],
        received: [
          { case_id: 'k1', doc_key: 'trade_licence' },
          { case_id: 'k1', doc_key: 'moa' },
        ],
        requirements: REQS,
      },
      NOW
    );
    expect(map.get('c2')).toEqual({ cases: [], deals: [] });
    const c1 = map.get('c1')!;
    expect(c1.cases.map((c) => [c.id, c.number, c.next])).toEqual([
      ['k2', 'SUB-26-00012', { kind: 'bank_query' }],
      ['k1', 'TC-26-04271-RAK', null],
    ]);
    expect(c1.deals[0]).toMatchObject({ id: 'd1', stageName: 'Qualified' });
    // A contact not asked for is never added.
    expect(map.has('c9')).toBe(false);
  });

  it('counts missing documents and a waiting customer from the flag rows', () => {
    const map = groupRecords(
      ['c1'],
      [caseRow(), caseRow({ id: 'k2', opened_at: '2026-12-10T00:00:00Z' })],
      [],
      {
        timers: [{ case_id: 'k2', timer: 'customer_reply', due_at: null }],
        received: [
          { case_id: 'k1', doc_key: 'moa' },
          { case_id: 'k2', doc_key: 'moa' },
          { case_id: 'k2', doc_key: 'trade_licence' },
        ],
        requirements: REQS,
      },
      NOW
    );
    // k2 has every document but a waiting customer; documents outrank it.
    expect(map.get('c1')!.cases.map((c) => [c.id, c.next])).toEqual([
      ['k1', { kind: 'documents', missing: 1 }],
      ['k2', { kind: 'customer_waiting' }],
    ]);
  });

  it('shows no next action when the flag reads failed', () => {
    const map = groupRecords(
      ['c1'],
      [caseRow({ stage: BANK_QUERY_STAGE })],
      [],
      null,
      NOW
    );
    expect(map.get('c1')!.cases[0].next).toBeNull();
  });

  it("keeps Compass's own status of a case, and null before it sends one", () => {
    const map = groupRecords(
      ['c1'],
      [
        caseRow({ group: { submission_status: 'To Submit' } }),
        caseRow({ id: 'k2', group: { submission_status: ' ' } }),
        caseRow({ id: 'k3', group: null }),
      ],
      [],
      NO_FLAGS,
      NOW
    );
    expect(map.get('c1')!.cases.map((c) => [c.id, c.submissionStatus])).toEqual(
      [
        ['k1', 'To Submit'],
        ['k2', null],
        ['k3', null],
      ]
    );
  });

  it('drops malformed rows', () => {
    const map = groupRecords(
      ['c1'],
      [caseRow({ stage: null }), caseRow({ id: '' }), 'junk'],
      [dealRow({ title: '' }), dealRow({ stage: null })],
      NO_FLAGS,
      NOW
    );
    expect(map.get('c1')!.cases).toEqual([]);
    expect(map.get('c1')!.deals.map((d) => d.stageName)).toEqual([null]);
  });
});

describe('primaryRecord and caseHref', () => {
  it('prefers a case, then a deal, and counts the rest', () => {
    const map = groupRecords(
      ['c1'],
      [caseRow()],
      [dealRow(), dealRow({ id: 'd2' })],
      NO_FLAGS,
      NOW
    );
    expect(primaryRecord(map.get('c1'))).toMatchObject({
      kind: 'case',
      more: 2,
    });
    const deals = groupRecords(['c1'], [], [dealRow()], NO_FLAGS, NOW);
    expect(primaryRecord(deals.get('c1'))).toMatchObject({
      kind: 'deal',
      more: 0,
    });
    expect(primaryRecord({ cases: [], deals: [] })).toBeNull();
    expect(primaryRecord(null)).toBeNull();
  });

  it('opens the documents tab when documents are what the case needs', () => {
    expect(
      caseHref({ id: 'k1', next: { kind: 'documents', missing: 1 } })
    ).toBe('/cases/k1?tab=documents');
    expect(caseHref({ id: 'k1', next: { kind: 'bank_query' } })).toBe(
      '/cases/k1'
    );
  });
});

describe('fetchContactRecords', () => {
  it('reads open cases and deals, then the cases flags', async () => {
    db.answers.cases = { data: [caseRow()], error: null };
    db.answers.deals = { data: [dealRow()], error: null };
    db.answers.case_doc_requirements = { data: REQS, error: null };
    db.answers.case_documents = {
      data: [{ case_id: 'k1', doc_key: 'moa' }],
      error: null,
    };
    const map = await fetchContactRecords(['c1', 'c1', 'c2'], NOW);
    expect(map.get('c1')!.cases[0].next).toEqual({
      kind: 'documents',
      missing: 1,
    });
    expect(map.get('c2')).toEqual({ cases: [], deals: [] });
    const op = (table: string) => db.calls.find((c) => c.table === table)!.ops;
    expect(op('cases')).toContainEqual([
      'select',
      [expect.stringContaining('group:submission_groups(submission_status)')],
    ]);
    expect(op('cases')).toContainEqual(['in', ['contact_id', ['c1', 'c2']]]);
    expect(op('cases')).toContainEqual(['is', ['closed_at', null]]);
    expect(op('deals')).toContainEqual(['not', ['status', 'in', '(won,lost)']]);
    expect(op('case_sla_timers')).toContainEqual(['is', ['stopped_at', null]]);
    expect(op('case_documents')).toContainEqual(['eq', ['status', 'received']]);
    expect(op('case_doc_requirements')).toContainEqual([
      'in',
      ['bank_code', ['RAK']],
    ]);
  });

  it('skips the flag reads when nobody has an open case', async () => {
    await fetchContactRecords(['c1'], NOW);
    expect(db.calls.map((c) => c.table).sort()).toEqual(['cases', 'deals']);
  });

  it('reads at most 100 contacts per request', async () => {
    await fetchContactRecords(
      Array.from({ length: 150 }, (_, i) => `c${i}`),
      NOW
    );
    expect(db.calls.filter((c) => c.table === 'cases')).toHaveLength(2);
  });

  it('rejects when the case or deal read fails, so the list shows no chips', async () => {
    db.answers.deals = { data: null, error: { code: '42501' } };
    await expect(fetchContactRecords(['c1'], NOW)).rejects.toEqual({
      code: '42501',
    });
  });

  it('keeps the chips but drops the next action when a flag read fails', async () => {
    db.answers.cases = {
      data: [caseRow({ stage: BANK_QUERY_STAGE })],
      error: null,
    };
    db.answers.case_sla_timers = { data: null, error: { code: '42501' } };
    const map = await fetchContactRecords(['c1'], NOW);
    expect(map.get('c1')!.cases).toHaveLength(1);
    expect(map.get('c1')!.cases[0].next).toBeNull();
  });
});

describe('the copy of case_inbox flags (change one, change both)', () => {
  it("still matches the latest case_inbox's flag rules", () => {
    const dir = join(process.cwd(), 'supabase/migrations');
    // The latest migration that (re)creates case_inbox, and its body.
    const create = /CREATE (?:OR REPLACE )?FUNCTION public\.case_inbox\(/g;
    const latest = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .filter((sql) => sql.match(create) !== null)
      .at(-1)!;
    const at = [...latest.matchAll(create)].at(-1)!.index;
    const body = latest.slice(at, latest.indexOf('$$;', at));
    expect(body).toContain(
      `c.stage = '${BANK_QUERY_STAGE}' AS bank_query_open`
    );
    expect(body).toContain("bool_or(x.timer = 'customer_reply')");
    expect(body).toContain('x.stopped_at IS NULL');
    expect(body).toContain('lower(btrim(r.product)) = lower(btrim(c.product))');
    expect(body).toContain("y.status = 'received'");
  });
});
