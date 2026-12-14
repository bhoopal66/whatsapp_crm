import { describe, expect, it } from 'vitest';

import { actionHash } from '@/lib/assist/canonical';

import { bankPackReason, planBankPack, type BankPackInput } from './bank-pack';
import { MAX_OPEN_PER_CASE } from './keys';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const K1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const K2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const KB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const COORD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const LEAD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SINCE = '2026-12-14T08:00:00.000Z';

const row = (over: Partial<BankPackInput['rows'][number]> = {}) => ({
  case_id: K1,
  bank_code: 'ENBD',
  since: SINCE,
  assignee: COORD,
  ...over,
});

const base = (over: Partial<BankPackInput> = {}): BankPackInput => ({
  accountId: A,
  cases: [
    { id: K1, account_id: A, closed_at: null },
    { id: K2, account_id: A, closed_at: null },
    { id: KB, account_id: B, closed_at: null },
  ],
  withdrawals: [],
  proposals: [],
  rows: [row()],
  ...over,
});

const HASH = (caseId: string) => actionHash('case_file_build', { caseId });

describe('bankPackReason', () => {
  it('names the bank code and nothing else', () => {
    expect(bankPackReason('ENBD')).toBe(
      'The case file is ready to build for ENBD.'
    );
    // Not a bank code (122's check): left out, never quoted.
    for (const odd of [null, '', 'enbd', 'Call +971 50 123 4567', 'A'])
      expect(bankPackReason(odd)).toBe('The case file is ready to build.');
  });
});

describe('planBankPack', () => {
  it('proposes one case_file_build to the named person, with a fixed reason', () => {
    expect(
      planBankPack(
        base({ rows: [row(), row({ case_id: K2, assignee: LEAD })] })
      )
    ).toEqual({
      planned: [
        {
          agent: 'bank_pack',
          caseId: K1,
          tool: 'case_file_build',
          args: { caseId: K1 },
          hash: HASH(K1),
          reason: 'The case file is ready to build for ENBD.',
          assignee: COORD,
        },
        {
          agent: 'bank_pack',
          caseId: K2,
          tool: 'case_file_build',
          args: { caseId: K2 },
          hash: HASH(K2),
          reason: 'The case file is ready to build for ENBD.',
          assignee: LEAD,
        },
      ],
      unassigned: 0,
    });
  });

  it('counts a ready case nobody could build, and proposes nothing for it', () => {
    const out = planBankPack(
      base({ rows: [row({ assignee: null }), row({ case_id: K2 })] })
    );
    expect(out.unassigned).toBe(1);
    expect(out.planned.map((p) => p.caseId)).toEqual([K2]);
  });

  it("never plans another workspace's case, a closed one or one being withdrawn", () => {
    expect(planBankPack(base({ rows: [row({ case_id: KB })] }))).toEqual({
      planned: [],
      unassigned: 0,
    });
    expect(
      planBankPack(
        base({
          cases: [{ id: K1, account_id: A, closed_at: '2026-12-13T00:00:00Z' }],
        })
      ).planned
    ).toEqual([]);
    expect(
      planBankPack(
        base({ withdrawals: [{ case_id: K1, state: 'awaiting_leader' }] })
      ).planned
    ).toEqual([]);
    // A settled withdrawal request does not hold the case.
    expect(
      planBankPack(base({ withdrawals: [{ case_id: K1, state: 'cancelled' }] }))
        .planned
    ).toHaveLength(1);
  });

  it('does not propose a build already open, or rejected since the case last changed', () => {
    const p = (status: string, created_at: string) => ({
      case_id: K1,
      agent: 'bank_pack',
      action_hash: HASH(K1),
      status,
      created_at,
    });
    expect(
      planBankPack(base({ proposals: [p('proposed', '2026-12-01T00:00:00Z')] }))
        .planned
    ).toEqual([]);
    expect(
      planBankPack(base({ proposals: [p('rejected', '2026-12-14T09:00:00Z')] }))
        .planned
    ).toEqual([]);
    // Rejected before the case last entered its stage or a file passed:
    // a new window, proposed again.
    expect(
      planBankPack(base({ proposals: [p('rejected', '2026-12-14T07:00:00Z')] }))
        .planned
    ).toHaveLength(1);
    // Another agent's proposal of the same action does not count.
    expect(
      planBankPack(
        base({
          proposals: [
            { ...p('proposed', '2026-12-14T09:00:00Z'), agent: 'sla_risk' },
          ],
        })
      ).planned
    ).toHaveLength(1);
  });

  it('plans one build per case, and keeps to the cap', () => {
    expect(planBankPack(base({ rows: [row(), row()] })).planned).toHaveLength(
      1
    );
    const full = Array.from({ length: MAX_OPEN_PER_CASE }, (_, i) => ({
      case_id: K1,
      agent: 'bank_pack',
      action_hash: `other-${i}`,
      status: 'approved',
      created_at: '2026-12-01T00:00:00Z',
    }));
    expect(planBankPack(base({ proposals: full })).planned).toEqual([]);
  });
});
