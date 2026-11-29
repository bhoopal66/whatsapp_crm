import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/typesafe', () => ({ getDecisionLayer: () => null }));

import { DESK_INTAKE_QS_VERSION } from '@/lib/typesafe/questions/desk-intake';

import {
  judgeInputFor,
  runDeskJudgeDemotions,
  runDeskJudgments,
} from './judge-runner';

const ITEM = {
  item_id: 'i1',
  account_id: 'a1',
  bank_code: null,
  kind: null,
  doc_key: null,
  note: 'licence for kite',
  original_name: 'tl.pdf',
  mime: 'application/pdf',
  storage_path: 'intake/i1/abc.pdf',
};

/** A fake service-role client: due rows, tables, and the RPCs it saw. */
function fakeAdmin(due: object[], opts: { recordError?: boolean } = {}) {
  const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
  const table = (name: string) => {
    const rows: Record<string, object[]> = {
      case_banks: [{ code: 'RAK', name: 'RAKBANK' }],
      desk_bank_codes: [{ bank_code: 'RAK', short_code: 'RKB' }],
      case_doc_requirements: [
        { doc_key: 'trade_licence', label: 'Trade licence', position: 1 },
      ],
      case_file_specs: [{ doc_key: 'moa' }],
    };
    const q = {
      select: () => q,
      eq: () => q,
      then: (f: (v: { data: object[] }) => unknown) =>
        Promise.resolve({ data: rows[name] ?? [] }).then(f),
    };
    return q;
  };
  return {
    rpcs,
    admin: {
      from: table,
      rpc: async (fn: string, args: Record<string, unknown>) => {
        rpcs.push({ fn, args });
        if (fn === 'desk_judge_items_due') return { data: due, error: null };
        if (fn === 'desk_judgment_record' && opts.recordError)
          return { data: null, error: { code: 'XX000' } };
        return { data: 1, error: null };
      },
    } as never,
  };
}

describe('judgeInputFor', () => {
  const facts = {
    banks: [{ code: 'RAK', name: 'RAKBANK', aliases: ['RKB'] }],
    docTypes: [{ key: 'trade_licence', definition: 'Trade licence' }],
    pages: ['TRADE LICENCE ...'],
  };
  const due = {
    itemId: 'i1',
    accountId: 'a1',
    bankCode: null,
    kind: null,
    docKey: null,
    note: 'n',
    originalName: 'f.pdf',
    mime: 'application/pdf',
    storagePath: 'p',
  };

  it('asks kind and bank only when the upload lacks them', () => {
    const open = judgeInputFor(due, facts);
    expect(open.askKind).toBe(true);
    expect(open.banks).toEqual(facts.banks);
    const tagged = judgeInputFor(
      { ...due, kind: 'new_case', bankCode: 'RAK' },
      facts
    );
    expect(tagged.askKind).toBe(false);
    expect(tagged.banks).toBeUndefined();
  });

  it('asks about the document only with text to read', () => {
    expect(judgeInputFor(due, facts).docTypes).toEqual(facts.docTypes);
    const image = judgeInputFor(due, { ...facts, pages: [] });
    expect(image.pages).toBeUndefined();
    expect(image.docTypes).toBeUndefined();
    expect(image.pageCount).toBeUndefined();
  });

  it('asks J6 for a pending document of a named slot, J10 for information', () => {
    const slot = judgeInputFor(
      { ...due, kind: 'pending_doc', docKey: 'trade_licence' },
      facts
    );
    expect(slot.slot).toEqual({
      key: 'trade_licence',
      definition: 'Trade licence',
    });
    const info = judgeInputFor({ ...due, kind: 'info' }, facts);
    expect(info.info).toEqual({ note: 'n', stage: '' });
    expect(info.slot).toBeUndefined();
  });
});

describe('runDeskJudgments', () => {
  it('does nothing without a TypeSafe layer', async () => {
    const { admin, rpcs } = fakeAdmin([ITEM]);
    expect(await runDeskJudgments(admin)).toBeNull();
    expect(rpcs).toHaveLength(0);
  });

  it('records the answers of a due upload, with its version and hash', async () => {
    const { admin, rpcs } = fakeAdmin([ITEM]);
    const judge = vi.fn().mockResolvedValue({
      ok: true,
      version: DESK_INTAKE_QS_VERSION,
      stateSha256: 'a'.repeat(64),
      latencyMs: 812.4,
      rows: [
        {
          question_id: 'J1',
          answer: 'new_case',
          probabilities: { new_case: 0.9 },
          p_answer: 0.9,
        },
      ],
    });
    const summary = await runDeskJudgments(admin, {
      judge,
      readPages: async () => ['TRADE LICENCE'],
      clock: () => new Date('2026-11-29T10:00:00Z'),
    });
    expect(summary).toEqual({
      due: 1,
      recorded: 1,
      failed: 0,
      nothingToAsk: 0,
    });
    expect(judge.mock.calls[0][0]).toMatchObject({
      accountId: 'a1',
      askKind: true,
      pages: ['TRADE LICENCE'],
    });
    const rec = rpcs.find((r) => r.fn === 'desk_judgment_record');
    expect(rec?.args).toMatchObject({
      p_item: 'i1',
      p_version: DESK_INTAKE_QS_VERSION,
      p_state_sha256: 'a'.repeat(64),
      p_latency_ms: 812,
    });
    expect(
      rpcs.find((r) => r.fn === 'desk_judge_items_due')?.args
    ).toMatchObject({ p_version: DESK_INTAKE_QS_VERSION });
  });

  it('records a failed or empty try as an attempt, final only when nothing to ask', async () => {
    const { admin, rpcs } = fakeAdmin([ITEM, { ...ITEM, item_id: 'i2' }]);
    const judge = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        errorCode: 'TIMEOUT',
        latencyMs: 2000,
      })
      .mockResolvedValueOnce({
        ok: false,
        errorCode: 'NOTHING_TO_ASK',
        latencyMs: 0,
      });
    const summary = await runDeskJudgments(admin, {
      judge,
      readPages: async () => [],
    });
    expect(summary).toMatchObject({ failed: 1, nothingToAsk: 1, recorded: 0 });
    const attempts = rpcs.filter((r) => r.fn === 'desk_judge_attempt');
    expect(
      attempts.map((a) => [a.args.p_item, a.args.p_error, a.args.p_final])
    ).toEqual([
      ['i1', 'TIMEOUT', false],
      ['i2', 'NOTHING_TO_ASK', true],
    ]);
  });

  it('never throws: a failed record is counted and the pass goes on', async () => {
    const { admin, rpcs } = fakeAdmin([ITEM, { ...ITEM, item_id: 'i2' }], {
      recordError: true,
    });
    const judge = vi.fn().mockResolvedValue({
      ok: true,
      version: DESK_INTAKE_QS_VERSION,
      stateSha256: 'b'.repeat(64),
      latencyMs: 5,
      rows: [],
    });
    const summary = await runDeskJudgments(admin, {
      judge,
      readPages: async () => [],
    });
    expect(summary).toMatchObject({ due: 2, recorded: 0, failed: 2 });
    expect(
      rpcs
        .filter((r) => r.fn === 'desk_judge_attempt')
        .map((r) => r.args.p_error)
    ).toEqual(['RUNNER_ERROR', 'RUNNER_ERROR']);
  });

  it('never reads the file of an image upload', async () => {
    const { admin } = fakeAdmin([{ ...ITEM, mime: 'image/jpeg' }]);
    const readPages = vi.fn();
    await runDeskJudgments(admin, {
      judge: vi.fn().mockResolvedValue({
        ok: false,
        errorCode: 'NOTHING_TO_ASK',
        latencyMs: 0,
      }),
      readPages,
    });
    expect(readPages).not.toHaveBeenCalled();
  });
});

describe('runDeskJudgeDemotions', () => {
  const demoted = {
    account_id: 'a1',
    question_id: 'J1',
    decided: 20,
    correct: 18,
    hit_rate: '0.9000',
    target: '0.980',
    demoted_at: '2026-11-29T10:00:00.123+00:00',
    lead_id: 'u-lead',
  };
  const adminAnswering = (answer: { data?: unknown; error?: unknown }) =>
    ({
      rpc: vi.fn().mockResolvedValue({ data: null, error: null, ...answer }),
    }) as never;

  it('raises one task per demotion for the lead, keyed so a retry is a no-op', async () => {
    const createTask = vi.fn().mockResolvedValue({ id: 't1', created: true });
    const summary = await runDeskJudgeDemotions(
      adminAnswering({ data: [demoted] }),
      createTask,
      () => new Date('2026-11-29T11:00:00Z')
    );
    expect(summary).toEqual({ demoted: 1, told: 1, failed: 0 });
    const task = createTask.mock.calls[0][1];
    expect(task).toMatchObject({
      accountId: 'a1',
      kind: 'follow_up',
      source: 'automation',
      sourceRef: 'desk_judge_demoted:J1:2026-11-29T10:00:00',
      assignedTo: 'u-lead',
    });
    expect(task.note).toContain('right 18 of 20 times (90%)');
    expect(task.note).toContain('the 98% target');
  });

  it('counts a task that was already raised as not told again', async () => {
    const createTask = vi.fn().mockResolvedValue({ id: 't1', created: false });
    expect(
      await runDeskJudgeDemotions(
        adminAnswering({ data: [demoted] }),
        createTask
      )
    ).toEqual({ demoted: 1, told: 0, failed: 0 });
  });

  it('never throws: a failed task is counted, a failed check is null', async () => {
    const createTask = vi.fn().mockRejectedValue(new Error('boom'));
    expect(
      await runDeskJudgeDemotions(
        adminAnswering({ data: [demoted] }),
        createTask
      )
    ).toEqual({ demoted: 1, told: 0, failed: 1 });
    expect(
      await runDeskJudgeDemotions(
        adminAnswering({ error: { code: '42883' } }),
        createTask
      )
    ).toBeNull();
    expect(
      await runDeskJudgeDemotions(adminAnswering({ data: 1 }), createTask)
    ).toEqual({ demoted: 0, told: 0, failed: 0 });
    const throwing = {
      rpc: vi.fn().mockRejectedValue(new Error('down')),
    } as never;
    expect(await runDeskJudgeDemotions(throwing, createTask)).toBeNull();
  });
});
