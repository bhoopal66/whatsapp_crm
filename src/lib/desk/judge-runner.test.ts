import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/typesafe', () => ({ getDecisionLayer: () => null }));
// The default case-file reader's two steps, for the read-failure tests.
const reads = vi.hoisted(() => ({
  readDocument: vi.fn(),
  extractPdfPages: vi.fn(),
}));
vi.mock('@/lib/case-files/bytes', () => ({
  readDocument: reads.readDocument,
}));
vi.mock('@/lib/ai/extract-text', () => ({
  extractPdfPages: reads.extractPdfPages,
}));

import { DESK_INTAKE_QS_VERSION } from '@/lib/typesafe/questions/desk-intake';

import {
  judgeInputFor,
  runDeskFileRescans,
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
    caseRef: null,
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

/** A fake whose RPCs answer from a table of results, recording each call. */
function rpcAdmin(
  answers: Record<string, { data?: unknown; error?: unknown }>
) {
  const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
  const q = {
    select: () => q,
    eq: () => q,
    then: (f: (v: { data: object[] }) => unknown) =>
      Promise.resolve({ data: [] }).then(f),
  };
  return {
    rpcs,
    admin: {
      from: () => q,
      rpc: async (fn: string, args: Record<string, unknown>) => {
        rpcs.push({ fn, args });
        return { data: null, error: null, ...(answers[fn] ?? { data: 1 }) };
      },
    } as never,
  };
}

const earlierRow = (fileId: string, version: number) => ({
  file_id: fileId,
  doc_key: 'trade_licence',
  version,
  customer_document_id: `d-${fileId}`,
  mime: 'application/pdf',
  storage_bucket: 'case-files',
  storage_path: `p/${fileId}.pdf`,
  media_url: null,
  sha256: null,
});

const J9_OK = {
  ok: true,
  version: DESK_INTAKE_QS_VERSION,
  stateSha256: 'c'.repeat(64),
  latencyMs: 300,
  rows: [
    {
      question_id: 'J9a',
      answer: 'yes',
      probabilities: { yes: 0.96, no: 0.04 },
      p_answer: 0.96,
    },
    {
      question_id: 'J9b',
      answer: 'no',
      probabilities: { yes: 0.2, no: 0.8 },
      p_answer: 0.8,
    },
  ],
};

describe('J9 on a waiting upload that names a case', () => {
  it("compares it with the case's earlier versions that have text", async () => {
    const { admin, rpcs } = rpcAdmin({
      desk_judge_items_due: { data: [{ ...ITEM, case_ref: '4271RAKD' }] },
      desk_judge_previous_files: {
        data: [earlierRow('f2', 2), earlierRow('f1', 1)],
      },
    });
    const judge = vi.fn().mockResolvedValue({ ...J9_OK, rows: [] });
    const readCaseFile = vi.fn(async (src: { customerDocumentId: string }) =>
      src.customerDocumentId === 'd-f2' ? ['TRADE LICENCE v2'] : ['  ']
    );
    await runDeskJudgments(admin, {
      judge,
      readPages: async () => ['TRADE LICENCE'],
      readCaseFile,
    });
    expect(
      rpcs.find((r) => r.fn === 'desk_judge_previous_files')?.args
    ).toEqual({ p_item: 'i1' });
    // v1 had no text: only v2 is compared.
    expect(judge.mock.calls[0][0].previous).toEqual([
      { label: 'trade_licence v2', text: 'TRADE LICENCE v2' },
    ]);
  });

  it('never looks for earlier files without a case or without text', async () => {
    const noCase = rpcAdmin({ desk_judge_items_due: { data: [ITEM] } });
    const judge = vi.fn().mockResolvedValue({ ...J9_OK, rows: [] });
    await runDeskJudgments(noCase.admin, {
      judge,
      readPages: async () => ['TRADE LICENCE'],
    });
    const noText = rpcAdmin({
      desk_judge_items_due: { data: [{ ...ITEM, case_ref: '4271RAKD' }] },
    });
    await runDeskJudgments(noText.admin, { judge, readPages: async () => [] });
    for (const f of [noCase, noText])
      expect(f.rpcs.map((r) => r.fn)).not.toContain(
        'desk_judge_previous_files'
      );
    expect(judge.mock.calls[0][0].previous).toBeUndefined();
  });
});

describe('runDeskFileRescans', () => {
  const due = {
    ...earlierRow('f3', 3),
    account_id: 'a1',
    case_id: 'k1',
    bank_code: 'RAK',
    mode: 'shadow',
  };

  it('does nothing without a TypeSafe layer', async () => {
    const { admin, rpcs } = rpcAdmin({});
    expect(await runDeskFileRescans(admin)).toBeNull();
    expect(rpcs).toHaveLength(0);
  });

  it('asks only J9 and records each answer with the file it was compared with', async () => {
    const { admin, rpcs } = rpcAdmin({
      desk_judge_files_due: { data: [due] },
      desk_judge_file_previous: {
        data: [earlierRow('f2', 2), earlierRow('f1', 1)],
      },
    });
    const judge = vi.fn().mockResolvedValue(J9_OK);
    const readCaseFile = vi.fn(async (src: { customerDocumentId: string }) => [
      `text of ${src.customerDocumentId}`,
    ]);
    const summary = await runDeskFileRescans(admin, {
      judge,
      readCaseFile,
      clock: () => new Date('2026-12-02T10:00:00Z'),
    });
    expect(summary).toEqual({
      due: 1,
      recorded: 1,
      failed: 0,
      nothingToAsk: 0,
    });
    expect(judge.mock.calls[0][0]).toMatchObject({
      accountId: 'a1',
      rescanOnly: true,
      pages: ['text of d-f3'],
      previous: [
        { label: 'trade_licence v2', text: 'text of d-f2' },
        { label: 'trade_licence v1', text: 'text of d-f1' },
      ],
    });
    // Read in the file's own workspace.
    expect(readCaseFile.mock.calls[0][0]).toMatchObject({
      accountId: 'a1',
      customerDocumentId: 'd-f3',
    });
    const rec = rpcs.find((r) => r.fn === 'desk_file_judgment_record');
    expect(rec?.args).toMatchObject({
      p_file: 'f3',
      p_version: DESK_INTAKE_QS_VERSION,
      p_state_sha256: 'c'.repeat(64),
      p_latency_ms: 300,
    });
    expect(
      (
        rec?.args.p_rows as { question_id: string; compared_file_id: string }[]
      ).map((r) => [r.question_id, r.compared_file_id])
    ).toEqual([
      ['J9a', 'f2'],
      ['J9b', 'f1'],
    ]);
  });

  it('maps J9a to the first earlier version that had text', async () => {
    const { admin, rpcs } = rpcAdmin({
      desk_judge_files_due: { data: [due] },
      desk_judge_file_previous: {
        data: [earlierRow('f2', 2), earlierRow('f1', 1)],
      },
    });
    const judge = vi.fn().mockResolvedValue({
      ...J9_OK,
      rows: [J9_OK.rows[0]],
    });
    await runDeskFileRescans(admin, {
      judge,
      readCaseFile: async (src) =>
        src.customerDocumentId === 'd-f2' ? [] : ['some text'],
    });
    const rec = rpcs.find((r) => r.fn === 'desk_file_judgment_record');
    expect(rec?.args.p_rows).toEqual([
      expect.objectContaining({ question_id: 'J9a', compared_file_id: 'f1' }),
    ]);
  });

  it('gives up for good when there is nothing to compare', async () => {
    const { admin, rpcs } = rpcAdmin({
      desk_judge_files_due: { data: [due] },
      desk_judge_file_previous: { data: [earlierRow('f2', 2)] },
    });
    const judge = vi.fn();
    const summary = await runDeskFileRescans(admin, {
      judge,
      readCaseFile: async (src) =>
        src.customerDocumentId === 'd-f3' ? ['text'] : [],
    });
    expect(judge).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ nothingToAsk: 1, recorded: 0 });
    expect(
      rpcs
        .filter((r) => r.fn === 'desk_file_judge_attempt')
        .map((r) => [r.args.p_file, r.args.p_error, r.args.p_final])
    ).toEqual([['f3', 'NOTHING_TO_COMPARE', true]]);
  });

  it('retries, never gives up, when a file could not be read this time', async () => {
    // Through the default reader: a storage error, a hash mismatch or an
    // extraction failure is not "no text".
    const failures: [string, () => void][] = [
      [
        'storage',
        () => reads.readDocument.mockResolvedValue({ kind: 'unavailable' }),
      ],
      [
        'mismatch',
        () => reads.readDocument.mockResolvedValue({ kind: 'mismatch' }),
      ],
      [
        'extraction',
        () => {
          reads.readDocument.mockResolvedValue({
            kind: 'bytes',
            bytes: new Uint8Array([1]),
          });
          reads.extractPdfPages.mockRejectedValue(new Error('timeout'));
        },
      ],
    ];
    for (const [name, fail] of failures) {
      reads.readDocument.mockReset();
      reads.extractPdfPages.mockReset();
      fail();
      const { admin, rpcs } = rpcAdmin({
        desk_judge_files_due: { data: [due] },
        desk_judge_file_previous: { data: [earlierRow('f2', 2)] },
      });
      Object.assign(admin as object, { storage: {} });
      const judge = vi.fn();
      const summary = await runDeskFileRescans(admin, { judge });
      expect(judge, name).not.toHaveBeenCalled();
      expect(summary, name).toMatchObject({ failed: 1, nothingToAsk: 0 });
      expect(
        rpcs
          .filter((r) => r.fn === 'desk_file_judge_attempt')
          .map((r) => [r.args.p_error, r.args.p_final]),
        name
      ).toEqual([['RUNNER_ERROR', false]]);
    }
  });

  it('retries when the file reads but an earlier version does not', async () => {
    const { admin, rpcs } = rpcAdmin({
      desk_judge_files_due: { data: [due] },
      desk_judge_file_previous: { data: [earlierRow('f2', 2)] },
    });
    const judge = vi.fn();
    const summary = await runDeskFileRescans(admin, {
      judge,
      readCaseFile: async (src) =>
        src.customerDocumentId === 'd-f2' ? null : ['text'],
    });
    expect(judge).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ failed: 1, nothingToAsk: 0 });
    expect(
      rpcs
        .filter((r) => r.fn === 'desk_file_judge_attempt')
        .map((r) => [r.args.p_error, r.args.p_final])
    ).toEqual([['RUNNER_ERROR', false]]);
  });

  it('never throws: a failed try is counted and retried later', async () => {
    const { admin, rpcs } = rpcAdmin({
      desk_judge_files_due: { data: [due] },
      desk_judge_file_previous: { data: [earlierRow('f2', 2)] },
      desk_file_judgment_record: { data: null, error: { code: 'XX000' } },
    });
    const summary = await runDeskFileRescans(admin, {
      judge: vi.fn().mockResolvedValue(J9_OK),
      readCaseFile: async () => ['text'],
    });
    expect(summary).toMatchObject({ due: 1, recorded: 0, failed: 1 });
    expect(
      rpcs
        .filter((r) => r.fn === 'desk_file_judge_attempt')
        .map((r) => [r.args.p_error, r.args.p_final])
    ).toEqual([['RUNNER_ERROR', false]]);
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
