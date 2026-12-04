import { describe, expect, it, vi } from 'vitest';
import type { TypeSafeGateway } from '../client';
import { testConfig, TEST_ACCOUNT } from '../test-helpers';
import {
  buildDeskIntakeQuestions,
  buildDeskIntakeState,
  maskDateOfBirth,
  runDeskIntakeJudgment,
  type DeskIntakeInput,
} from './desk-intake';
import { DESK_INTAKE_QS_VERSION } from '../questions/desk-intake';

type Ask = TypeSafeGateway['ask'];

function fakeGateway(...replies: Awaited<ReturnType<Ask>>[]) {
  const ask = vi.fn<Ask>();
  for (const r of replies) ask.mockResolvedValueOnce(r);
  return { gateway: { ask } as unknown as TypeSafeGateway, ask };
}

const answered = (answers: Record<string, unknown>) =>
  ({
    ok: true,
    result: { answers },
    latencyMs: 7,
    modelMismatch: false,
  }) as unknown as Awaited<ReturnType<Ask>>;

const failed = (errorCode: string) =>
  ({ ok: false, errorCode, latencyMs: 2000 }) as unknown as Awaited<
    ReturnType<Ask>
  >;

const config = testConfig();
const deps = (gateway: TypeSafeGateway) => ({ config, gateway });

const FULL: DeskIntakeInput = {
  accountId: TEST_ACCOUNT,
  askKind: true,
  banks: [
    { code: 'RAK', name: 'RAKBANK', aliases: ['rak bank'] },
    { code: 'ENBD', name: 'Emirates NBD', aliases: [] },
  ],
  caption: 'licence for rak',
  note: 'new one',
  fileName: 'tl.pdf',
  pages: ['TRADE LICENSE page one', 'page two'],
  pageCount: 2,
  docTypes: [
    { key: 'trade_licence', definition: 'the trade licence' },
    { key: 'moa', definition: 'memorandum of association' },
  ],
  slot: { key: 'trade_licence', definition: 'the trade licence' },
  previous: [
    { label: 'v1', text: 'old scan' },
    { label: 'v2', text: 'older scan' },
  ],
  info: { note: 'bank wants it today', stage: 'bank_review' },
};

describe('buildDeskIntakeQuestions', () => {
  it('asks only what the inputs allow', () => {
    expect(Object.keys(buildDeskIntakeQuestions({}))).toEqual([]);
    expect(Object.keys(buildDeskIntakeQuestions({ askKind: true }))).toEqual([
      'J1',
    ]);
    // No file text: no J3, J6, J7 or J9 even when their other inputs exist.
    expect(
      Object.keys(
        buildDeskIntakeQuestions({
          docTypes: FULL.docTypes,
          slot: FULL.slot,
          previous: FULL.previous,
          pages: [],
          banks: [],
        })
      )
    ).toEqual([]);
    expect(Object.keys(buildDeskIntakeQuestions(FULL))).toEqual([
      'J1',
      'J2',
      'J3',
      'J6',
      'J7a',
      'J7b',
      'J9a',
      'J9b',
      'J10a',
      'J10b',
    ]);
  });

  it('J2 offers exactly the given bank codes plus none_stated', () => {
    const q = buildDeskIntakeQuestions(FULL).J2 as {
      criteria: Record<string, unknown>;
    };
    expect(Object.keys(q.criteria)).toEqual(['RAK', 'ENBD', 'none_stated']);
  });

  it('J3 offers exactly the given doc keys plus other and unreadable', () => {
    const q = buildDeskIntakeQuestions(FULL).J3 as {
      criteria: Record<string, unknown>;
    };
    expect(Object.keys(q.criteria)).toEqual([
      'trade_licence',
      'moa',
      'other',
      'unreadable',
    ]);
  });

  it('caps J9 at three earlier versions', () => {
    const previous = [1, 2, 3, 4].map((n) => ({ label: `v${n}`, text: 't' }));
    const ids = Object.keys(
      buildDeskIntakeQuestions({ pages: ['x'], previous })
    ).filter((k) => k.startsWith('J9'));
    expect(ids).toEqual(['J9a', 'J9b', 'J9c']);
  });

  it('asks a filed file only J9, still sending its text', () => {
    const input = {
      pages: ['TRADE LICENCE 123'],
      previous: [{ label: 'trade_licence v2', text: 'TRADE LICENCE 123' }],
      rescanOnly: true,
    };
    expect(Object.keys(buildDeskIntakeQuestions(input))).toEqual(['J9a']);
    const state = buildDeskIntakeState(input);
    expect(state.document?.pages).toEqual(['TRADE LICENCE 123']);
    expect(Object.keys(state.previous ?? {})).toEqual(['J9a']);
    // Without the flag the same file is also asked J7.
    expect(
      Object.keys(buildDeskIntakeQuestions({ ...input, rescanOnly: false }))
    ).toEqual(['J7a', 'J7b', 'J9a']);
  });
});

describe('masking', () => {
  const SECRETS = [
    'A1234567',
    'Z 1234567',
    '784-1990-1234567-1',
    'AE07 0331 2345 6789 0123 456',
    '12/03/1985',
    '1985-03-12',
  ];
  const text = [
    'Passport A1234567, passport no Z 1234567.',
    'EID 784-1990-1234567-1, IBAN AE07 0331 2345 6789 0123 456.',
    'Date of birth: 12/03/1985. DOB 1985-03-12. تاريخ الميلاد 12/03/1985.',
    'Expiry: 12/03/2027',
  ].join('\n');

  it('never sends a passport, EID, IBAN or labelled date of birth', () => {
    const state = buildDeskIntakeState({
      askKind: true,
      caption: text,
      note: text,
      fileName: text,
      pages: [text, text],
      banks: [{ code: 'RAK', name: text, aliases: [text] }],
      docTypes: [{ key: 'trade_licence', definition: text }],
      slot: { key: 'trade_licence', definition: text },
      previous: [{ label: text, text }],
      info: { note: text, stage: text },
    });
    const sent = JSON.stringify(state);
    for (const s of SECRETS) expect(sent).not.toContain(s);
    // An unlabelled expiry date is what the desk needs: it survives.
    expect(sent).toContain('Expiry: 12/03/2027');
    expect(sent).toContain('[DOB]');
  });

  it('masks labelled birth dates in common formats', () => {
    for (const s of [
      'Date of Birth: 12/03/1985',
      'DOB 1985-03-12',
      'D.O.B. 12.03.1985',
      'Birth date - 12 Mar 1985',
      'born on March 12, 1985',
      'تاريخ الميلاد 12/03/1985',
      'Date of Birth / تاريخ الميلاد: ١٢/٠٣/١٩٨٥',
    ])
      expect(maskDateOfBirth(s)).toMatch(/\[DOB\]$/);
    expect(maskDateOfBirth('Expiry: 12/03/2027')).toBe('Expiry: 12/03/2027');
    expect(maskDateOfBirth('Issue date 01/02/2020')).toBe(
      'Issue date 01/02/2020'
    );
  });
});

describe('runDeskIntakeJudgment', () => {
  it('asks nothing when there is nothing to ask', async () => {
    const { gateway, ask } = fakeGateway();
    const r = await runDeskIntakeJudgment(deps(gateway), {
      accountId: TEST_ACCOUNT,
    });
    expect(r).toEqual({ ok: false, errorCode: 'NOTHING_TO_ASK', latencyMs: 0 });
    expect(ask).not.toHaveBeenCalled();
  });

  it('maps choice, noul and score answers to record rows', async () => {
    const { gateway, ask } = fakeGateway(
      answered({
        J1: {
          choice: 'pending_doc',
          confidence: 0.7,
          probabilities: { pending_doc: 0.8, new_case: 0.1, info: 0.1 },
        },
        J2: {
          choice: 'RAK',
          confidence: 0.6,
          probabilities: { RAK: 0.9, ENBD: 1.4, none_stated: -0.2 },
        },
        // Not offered: dropped.
        J3: { choice: 'passport', confidence: 0.9, probabilities: {} },
        J6: { noul: 0.92 },
        J7a: { noul: 0.2 },
        J7b: { noul: 0.5 },
        J9a: { noul: 0.1 },
        // Missing answer: dropped.
        J10a: { noul: 0.75 },
        J10b: {
          score: 2.4,
          confidence: 0.55,
          probabilities: { 0: 0.05, 1: 0.15, 2: 0.6, 3: 0.2 },
        },
      })
    );
    const r = await runDeskIntakeJudgment(deps(gateway), FULL);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toBe('desk_intake');
    expect(ask.mock.calls[0]![4]).toEqual({ deadlineMs: 2000 });
    if (!r.ok) throw new Error(r.errorCode);
    expect(r.version).toBe(DESK_INTAKE_QS_VERSION);
    expect(r.stateSha256).toMatch(/^[0-9a-f]{64}$/);
    const by = Object.fromEntries(r.rows.map((x) => [x.question_id, x]));
    expect(Object.keys(by)).toEqual([
      'J1',
      'J2',
      'J6',
      'J7a',
      'J7b',
      'J9a',
      'J10a',
      'J10b',
    ]);
    expect(by.J1).toEqual({
      question_id: 'J1',
      answer: 'pending_doc',
      probabilities: { new_case: 0.1, pending_doc: 0.8, info: 0.1 },
      p_answer: 0.8,
    });
    expect(by.J2!.probabilities).toEqual({ RAK: 0.9, ENBD: 1, none_stated: 0 });
    expect(by.J6).toEqual({
      question_id: 'J6',
      answer: 'yes',
      probabilities: { yes: 0.92, no: 1 - 0.92 },
      p_answer: 0.92,
    });
    expect(by.J7a!.answer).toBe('no');
    expect(by.J7a!.p_answer).toBeCloseTo(0.8);
    expect(by.J7b!.answer).toBe('yes');
    expect(by.J10b).toEqual({
      question_id: 'J10b',
      answer: 'high',
      probabilities: { low: 0.05, medium: 0.15, high: 0.6, urgent: 0.2 },
      p_answer: 0.55,
    });
    for (const row of r.rows) {
      expect(row.question_id).toMatch(/^J[0-9]{1,2}[a-z]?$/);
      expect(row.answer).toMatch(/^[A-Za-z0-9_]{1,64}$/);
      expect(row.p_answer).toBeGreaterThanOrEqual(0);
      expect(row.p_answer).toBeLessThanOrEqual(1);
    }
  });

  it('rounds the urgency score to its level', async () => {
    const { gateway } = fakeGateway(
      answered({ J10a: { noul: 0.9 }, J10b: { score: 2.6, probabilities: {} } })
    );
    const r = await runDeskIntakeJudgment(deps(gateway), {
      accountId: TEST_ACCOUNT,
      info: FULL.info,
    });
    if (!r.ok) throw new Error(r.errorCode);
    expect(r.rows[1]).toMatchObject({ answer: 'urgent', p_answer: 0 });
  });

  it('never offers or emits a code label the record would refuse', async () => {
    const { gateway } = fakeGateway(
      answered({ J2: { choice: 'bad code', probabilities: {} } })
    );
    const input = {
      accountId: TEST_ACCOUNT,
      banks: [
        { code: 'bad code', name: 'x', aliases: [] },
        { code: 'none_stated', name: 'y', aliases: [] },
        { code: 'RAK', name: 'RAKBANK', aliases: [] },
      ],
    };
    const q = buildDeskIntakeQuestions(input).J2 as {
      criteria: Record<string, unknown>;
    };
    expect(Object.keys(q.criteria)).toEqual(['RAK', 'none_stated']);
    const r = await runDeskIntakeJudgment(deps(gateway), input);
    if (!r.ok) throw new Error(r.errorCode);
    expect(r.rows).toEqual([]);
  });

  it('retries once on a timeout, then gives up', async () => {
    const twice = fakeGateway(failed('TIMEOUT'), failed('TIMEOUT'));
    const r = await runDeskIntakeJudgment(deps(twice.gateway), FULL);
    expect(r).toEqual({ ok: false, errorCode: 'TIMEOUT', latencyMs: 4000 });
    expect(twice.ask).toHaveBeenCalledTimes(2);

    const recovers = fakeGateway(
      failed('TIMEOUT'),
      answered({ J1: { choice: 'info', probabilities: { info: 1 } } })
    );
    const ok = await runDeskIntakeJudgment(deps(recovers.gateway), {
      accountId: TEST_ACCOUNT,
      askKind: true,
    });
    expect(ok.ok).toBe(true);
    expect(recovers.ask).toHaveBeenCalledTimes(2);
  });

  it('does not retry other failures, and refuses a model mismatch', async () => {
    const server = fakeGateway(failed('SERVER'));
    expect(await runDeskIntakeJudgment(deps(server.gateway), FULL)).toEqual({
      ok: false,
      errorCode: 'SERVER',
      latencyMs: 2000,
    });
    expect(server.ask).toHaveBeenCalledTimes(1);

    const mismatch = fakeGateway({
      ...(answered({}) as object),
      modelMismatch: true,
    } as Awaited<ReturnType<Ask>>);
    const r = await runDeskIntakeJudgment(deps(mismatch.gateway), FULL);
    expect(r).toMatchObject({ ok: false, errorCode: 'MODEL_MISMATCH' });
  });

  it('is off for an account the install does not allow', async () => {
    const { gateway, ask } = fakeGateway();
    const r = await runDeskIntakeJudgment(
      { config: testConfig({ accounts: [] }), gateway },
      FULL
    );
    expect(r).toMatchObject({ ok: false, errorCode: 'DISABLED' });
    expect(ask).not.toHaveBeenCalled();
  });

  it('hashes equal input to the same state digest', async () => {
    const a = fakeGateway(answered({}));
    const b = fakeGateway(answered({}));
    const ra = await runDeskIntakeJudgment(deps(a.gateway), { ...FULL });
    const rb = await runDeskIntakeJudgment(deps(b.gateway), { ...FULL });
    if (!ra.ok || !rb.ok) throw new Error('expected ok');
    expect(ra.stateSha256).toBe(rb.stateSha256);
    const rc = await runDeskIntakeJudgment(
      deps(fakeGateway(answered({})).gateway),
      {
        ...FULL,
        note: 'different',
      }
    );
    if (!rc.ok) throw new Error('expected ok');
    expect(rc.stateSha256).not.toBe(ra.stateSha256);
  });
});
