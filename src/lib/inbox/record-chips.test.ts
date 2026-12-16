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
    for (const op of ['select', 'in', 'is', 'not'])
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
  fetchContactRecords,
  groupRecords,
  primaryRecord,
} from './record-chips';

const caseRow = (over: Record<string, unknown> = {}) => ({
  id: 'k1',
  contact_id: 'c1',
  case_number: 'TC-26-04271-RAK',
  ref_number: 'SUB-26-00012',
  bank_code: 'RAK',
  stage: 'submitted',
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

beforeEach(() => {
  db.calls.length = 0;
  for (const k of Object.keys(db.answers)) delete db.answers[k];
});

describe('groupRecords', () => {
  it('gives every contact asked for an entry, newest first', () => {
    const map = groupRecords(
      ['c1', 'c2'],
      [
        caseRow(),
        caseRow({
          id: 'k2',
          case_number: null,
          opened_at: '2026-12-10T00:00:00Z',
        }),
      ],
      [dealRow(), dealRow({ id: 'd2', contact_id: 'c9' })]
    );
    expect(map.get('c2')).toEqual({ cases: [], deals: [] });
    const c1 = map.get('c1')!;
    expect(c1.cases.map((c) => [c.id, c.number])).toEqual([
      ['k2', 'SUB-26-00012'],
      ['k1', 'TC-26-04271-RAK'],
    ]);
    expect(c1.deals).toEqual([
      {
        id: 'd1',
        title: 'Business account',
        stageName: 'Qualified',
        createdAt: '2026-11-01T00:00:00Z',
      },
    ]);
    // A contact not asked for is never added.
    expect(map.has('c9')).toBe(false);
  });

  it('drops malformed rows', () => {
    const map = groupRecords(
      ['c1'],
      [caseRow({ stage: null }), caseRow({ id: '' }), 'junk'],
      [dealRow({ title: '' }), dealRow({ stage: null })]
    );
    expect(map.get('c1')!.cases).toEqual([]);
    expect(map.get('c1')!.deals.map((d) => d.stageName)).toEqual([null]);
    expect(groupRecords(['c1'], null, undefined).get('c1')).toEqual({
      cases: [],
      deals: [],
    });
  });
});

describe('primaryRecord', () => {
  it('prefers a case, then a deal, and counts the rest', () => {
    const map = groupRecords(
      ['c1'],
      [caseRow()],
      [dealRow(), dealRow({ id: 'd2' })]
    );
    expect(primaryRecord(map.get('c1'))).toMatchObject({
      kind: 'case',
      more: 2,
    });
    const deals = groupRecords(['c1'], [], [dealRow()]);
    expect(primaryRecord(deals.get('c1'))).toMatchObject({
      kind: 'deal',
      more: 0,
    });
    expect(primaryRecord({ cases: [], deals: [] })).toBeNull();
    expect(primaryRecord(null)).toBeNull();
  });
});

describe('fetchContactRecords', () => {
  it('reads open cases and open deals of the contacts, once each', async () => {
    db.answers.cases = { data: [caseRow()], error: null };
    db.answers.deals = { data: [dealRow()], error: null };
    const map = await fetchContactRecords(['c1', 'c1', 'c2']);
    expect(map.get('c1')!.cases).toHaveLength(1);
    expect(map.get('c2')).toEqual({ cases: [], deals: [] });
    const cases = db.calls.find((c) => c.table === 'cases')!;
    expect(cases.ops).toContainEqual(['in', ['contact_id', ['c1', 'c2']]]);
    expect(cases.ops).toContainEqual(['is', ['closed_at', null]]);
    const deals = db.calls.find((c) => c.table === 'deals')!;
    expect(deals.ops).toContainEqual(['not', ['status', 'in', '(won,lost)']]);
  });

  it('reads at most 100 contacts per request', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `c${i}`);
    await fetchContactRecords(ids);
    expect(db.calls.filter((c) => c.table === 'cases')).toHaveLength(2);
  });

  it('rejects when a read fails, so the list shows no chips', async () => {
    db.answers.deals = { data: null, error: { code: '42501' } };
    await expect(fetchContactRecords(['c1'])).rejects.toEqual({
      code: '42501',
    });
  });
});
