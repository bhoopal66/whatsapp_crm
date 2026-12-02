import { describe, expect, it, vi } from 'vitest';
import type { TypeSafeGateway } from '../client';
import { testConfig, TEST_ACCOUNT } from '../test-helpers';
import { allFieldValues } from '@/lib/doc-reading/fields';
import {
  buildDocReadQuestions,
  buildDocReadState,
  runDocReadJudgment,
  type DocReadInput,
} from './doc-read';
import { DOC_READ_QS_VERSION } from '../questions/doc-read';

type Ask = TypeSafeGateway['ask'];

function fakeGateway(...replies: Awaited<ReturnType<Ask>>[]) {
  const ask = vi.fn<Ask>();
  for (const r of replies) ask.mockResolvedValueOnce(r);
  return { gateway: { ask } as unknown as TypeSafeGateway, ask };
}

const answered = (answers: Record<string, unknown>, modelMismatch = false) =>
  ({
    ok: true,
    result: { answers },
    latencyMs: 9,
    modelMismatch,
  }) as unknown as Awaited<ReturnType<Ask>>;

const config = testConfig();
const deps = (gateway: TypeSafeGateway) => ({ config, gateway });

const INPUT: DocReadInput = {
  accountId: TEST_ACCOUNT,
  text: 'Emirates ID 784-1985-1234567-1\nDate of Birth 01/02/1985\nName: Ahmed',
  candidates: ['a UAE Emirates ID card', 'a passport data page'],
  foundFields: ['id_number', 'name', 'NOT A NAME'],
  missingFields: ['expiry_date'],
};

describe('buildDocReadState', () => {
  it('masks identifiers and birth dates, offers ordinals, sends names only', () => {
    const s = buildDocReadState(INPUT);
    expect(s.document.text).not.toContain('784-1985-1234567-1');
    expect(s.document.text).not.toContain('01/02/1985');
    expect(s.document.text).toContain('[DOB]');
    expect(Object.keys(s.candidates)).toEqual(['t1', 't2']);
    expect(s.document.found_fields).toEqual(['id_number', 'name']);
    expect(s.document.missing_fields).toEqual(['expiry_date']);
    expect(JSON.stringify(s)).not.toContain(TEST_ACCOUNT);
  });

  it('clips the text', () => {
    const s = buildDocReadState({ ...INPUT, text: 'word '.repeat(5000) });
    expect(s.document.text.length).toBeLessThanOrEqual(3000);
  });
});

describe('buildDocReadQuestions', () => {
  it('offers one option per candidate plus none', () => {
    const q = buildDocReadQuestions(2) as unknown as Record<
      string,
      { options?: Record<string, string> }
    >;
    expect(Object.keys(q)).toEqual(['type', 'readability']);
    expect(JSON.stringify(q.type)).toContain('t2');
    expect(JSON.stringify(q.type)).not.toContain('t3');
  });
});

describe('runDocReadJudgment', () => {
  it('maps the kind ordinal and readability with their probabilities', async () => {
    const { gateway, ask } = fakeGateway(
      answered({
        type: { choice: 't1', probabilities: { t1: 0.8, t2: 0.1, none: 0.1 } },
        readability: {
          choice: 'partly',
          probabilities: { readable: 0.2, partly: 0.7, unreadable: 0.1 },
        },
      })
    );
    const j = await runDocReadJudgment(deps(gateway), INPUT);
    expect(j).toMatchObject({
      ok: true,
      version: DOC_READ_QS_VERSION,
      typeIndex: 0,
      pType: 0.8,
      readability: 'partly',
      pReadability: 0.7,
    });
    expect(ask.mock.calls[0]![0]).toBe('doc_read');
  });

  it('reads none as no kind', async () => {
    const { gateway } = fakeGateway(
      answered({
        type: { choice: 'none', confidence: 0.9 },
        readability: { choice: 'unreadable', confidence: 0.95 },
      })
    );
    const j = await runDocReadJudgment(deps(gateway), INPUT);
    expect(j).toMatchObject({ ok: true, typeIndex: null, pType: 0.9 });
  });

  it('refuses a kind or readability that was not offered', async () => {
    const { gateway } = fakeGateway(
      answered({
        type: { choice: 't3' },
        readability: { choice: 'readable' },
      }),
      answered({
        type: { choice: 't1' },
        readability: { choice: 'perfect' },
      })
    );
    expect(await runDocReadJudgment(deps(gateway), INPUT)).toMatchObject({
      ok: false,
      errorCode: 'BAD_RESPONSE',
    });
    expect(await runDocReadJudgment(deps(gateway), INPUT)).toMatchObject({
      ok: false,
      errorCode: 'BAD_RESPONSE',
    });
  });

  it('treats a model mismatch and a failure as failures', async () => {
    const { gateway } = fakeGateway(
      answered(
        { type: { choice: 't1' }, readability: { choice: 'readable' } },
        true
      ),
      {
        ok: false,
        errorCode: 'TIMEOUT',
        latencyMs: 4000,
      } as unknown as Awaited<ReturnType<Ask>>
    );
    expect(await runDocReadJudgment(deps(gateway), INPUT)).toMatchObject({
      ok: false,
      errorCode: 'MODEL_MISMATCH',
    });
    expect(await runDocReadJudgment(deps(gateway), INPUT)).toMatchObject({
      ok: false,
      errorCode: 'TIMEOUT',
    });
  });

  it('asks nothing for an account the install does not allow', async () => {
    const { gateway, ask } = fakeGateway();
    const j = await runDocReadJudgment(
      { config: testConfig({ accounts: ['someone-else'] }), gateway },
      INPUT
    );
    expect(j).toMatchObject({ ok: false, errorCode: 'DISABLED' });
    expect(ask).not.toHaveBeenCalled();
  });
});

describe('no value reaches Jev', () => {
  const PASSPORT = [
    'UNITED ARAB EMIRATES PASSPORT',
    'Passport No. N1234567',
    'Surname: ALMANSOORI Given names: AHMED KHALID',
    'Nationality: EMIRATI',
    'Date of birth 12 MAR 1985  Date of expiry 01/02/2030',
    'P<AREALMANSOORI<<AHMED<KHALID<<<<<<<<<<<<<<<',
    'N1234567<4ARE8503127M3002011<<<<<<<<<<<<<<02',
  ].join('\n');
  const EID = [
    'Resident Identity Card',
    'ID Number 784-1985-1234567-1',
    'Name: Fatima Hassan Saeed',
    'Nationality: Jordan',
    'Expiry Date 12/05/2028',
  ].join('\n');
  const SECRETS: Record<string, string[]> = {
    passport: [
      'ALMANSOORI',
      'AHMED',
      'KHALID',
      'EMIRATI',
      'N1234567',
      '1985',
      '2030',
      '850312',
      '300201',
    ],
    eid: ['784', '1234567', 'Fatima', 'Hassan', 'Saeed', 'Jordan', '2028'],
  };

  it.each([
    ['passport', PASSPORT],
    ['eid', EID],
  ])('masks every value of a %s sample', (kind, text) => {
    const s = buildDocReadState({
      ...INPUT,
      text,
      values: allFieldValues(text),
    });
    const sent = JSON.stringify(s);
    for (const secret of SECRETS[kind]!)
      expect(sent.toLowerCase(), secret).not.toContain(secret.toLowerCase());
    // The shape is still there for the readability question.
    expect(s.document.text).toMatch(/Nationality/);
    if (kind === 'passport') expect(s.document.text).toContain('[MRZ]');
  });
});
