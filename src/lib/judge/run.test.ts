import { describe, expect, it } from 'vitest';

import { DEFAULT_SETTINGS, type JudgeSettings } from './bands';
import { fakeJudge, type FakeScript } from './fake';
import { leaks, PII_TEXT } from './test-fixtures';
import { judgeItem, type RunDeps } from './run';
import type { ItemInput, JudgmentRow, VersionFile } from './store';
import type { DocText } from './text';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const ACTOR = '00000000-0000-4000-8000-0000000000b1';
const ITEM = '00000000-0000-4000-8000-0000000000c1';
const CASE_RAK = '00000000-0000-4000-8000-0000000000d1';
const CASE_ENBD = '00000000-0000-4000-8000-0000000000d2';

const INPUT: ItemInput = {
  item: {
    id: ITEM,
    kind: null,
    bankCode: null,
    docKey: null,
    caseRef: null,
    companyName: 'Kite General Trading',
    note: 'For RAK, the customer says it is urgent. Passport N1234567',
    originalName: 'licence 784-1985-1234567-1.pdf',
    mime: 'application/pdf',
    storagePath: `intake/${ITEM}/${'a'.repeat(64)}.pdf`,
    sizeBytes: 1000,
    queueBankCode: null,
    queueReason: 'NO_KIND',
  },
  banks: [
    { code: 'ENBD', name: 'Emirates NBD' },
    { code: 'RAK', name: 'RAKBANK' },
  ],
  checklists: {
    RAK: [
      { docKey: 'trade_licence', label: 'Trade licence' },
      { docKey: 'bank_statements', label: 'Bank statements (6 months)' },
    ],
    ENBD: [{ docKey: 'trade_licence', label: 'Trade licence' }],
  },
  candidates: [
    {
      caseId: CASE_RAK,
      caseNumber: 'TC-26-00001-RAK',
      bankCode: 'RAK',
      product: 'Business account',
      legalName: 'Kite General Trading LLC',
      byRef: false,
      missing: ['trade_licence'],
    },
    {
      caseId: CASE_ENBD,
      caseNumber: 'TC-26-00001-ENB',
      bankCode: 'ENBD',
      product: 'Business account',
      legalName: 'Kite General Trading LLC',
      byRef: false,
      missing: [],
    },
  ],
};

const TEXT: DocText = {
  readable: true,
  firstPage: `${PII_TEXT}\nLicence No: CN-1234567\nTrade Name: Kite General Trading L.L.C`,
  firstPages: `${PII_TEXT}\nLicence No: CN-1234567\nTrade Name: Kite General Trading L.L.C`,
};

function harness(
  script: FakeScript,
  opts: {
    settings?: Partial<JudgeSettings>;
    input?: ItemInput;
    port?: 'none';
    versions?: VersionFile[];
  } = {}
) {
  const calls: string[] = [];
  const recorded: JudgmentRow[] = [];
  const port = fakeJudge(script);
  const deps: RunDeps = {
    port: opts.port === 'none' ? null : port,
    store: {
      settings: async () => {
        calls.push('settings');
        return { ...DEFAULT_SETTINGS, ...opts.settings };
      },
      itemInput: async () => {
        calls.push('itemInput');
        return opts.input ?? INPUT;
      },
      versions: async () => {
        calls.push('versions');
        return opts.versions ?? [];
      },
      record: async (_a, _i, rows) => {
        calls.push('record');
        recorded.push(...rows);
        return rows.length;
      },
    },
    itemText: async () => TEXT,
    versionText: async () => TEXT,
  };
  return { deps, calls, recorded, port };
}

const LIVE = { enabled: true, mode: 'live' as const };

const GOOD: FakeScript = (call) => {
  const q = call.questions;
  if ('j1_kind' in q)
    return {
      j1_kind: { choice: 'pending_doc', p: 0.95 },
      j2_bank: { choice: 'RAK', p: 0.96 },
      j3_doc_type: { choice: 'trade_licence', p: 0.97 },
      j5_same_entity: 0.96,
      j7_legible: 0.97,
      j7_complete: 0.2,
      j10_action: 0.92,
      j10_urgency: 2,
    };
  return {
    j4_case: { choice: 'c1', p: 0.95 },
    j8_licence_no: { choice: 'L1', p: 0.95 },
    j8_expiry: { choice: 'E1', p: 0.7 },
    j8_legal_name: { choice: 'N1', p: 0.93 },
  };
};

describe('judgeItem', () => {
  it('not configured: answers so without reading anything', async () => {
    const h = harness(GOOD, { port: 'none' });
    expect(await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM)).toEqual({
      status: 'not_configured',
    });
    expect(h.calls).toEqual([]);
  });

  it('off by default: nothing is asked or stored', async () => {
    const h = harness(GOOD);
    expect(await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM)).toEqual({
      status: 'off',
    });
    expect(h.port.calls).toHaveLength(0);
    expect(h.calls).toEqual(['settings']);
  });

  it('shadow stores every answer and shows nothing', async () => {
    const h = harness(GOOD, { settings: { enabled: true } });
    const out = await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    expect(out).toEqual({ status: 'shadow', recorded: h.recorded.length });
    expect(h.recorded.length).toBeGreaterThan(8);
    for (const r of h.recorded) {
      expect(r.mode).toBe('shadow');
      expect(r.band_shown ?? null).toBeNull();
      expect(r.state_sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    // the raw band is still computed, for the weekly evaluation
    expect(h.recorded.find((r) => r.question_id === 'j3_doc_type')?.band).toBe(
      'strong'
    );
  });

  it('one request for the independent questions, a second only for J4/J8', async () => {
    const h = harness(GOOD, { settings: LIVE });
    await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    expect(h.port.calls).toHaveLength(2);
    const [first, second] = h.port.calls.map((c) => Object.keys(c.questions));
    expect(first).toEqual(
      expect.arrayContaining([
        'j1_kind',
        'j2_bank',
        'j3_doc_type',
        'j5_same_entity',
        'j7_legible',
        'j7_complete',
        'j10_action',
        'j10_urgency',
      ])
    );
    expect(first).not.toContain('j4_case');
    expect(second).toEqual(
      expect.arrayContaining(['j4_case', 'j8_licence_no', 'j8_expiry'])
    );
    // J4 after J2: only the RAK case is offered
    expect(Object.keys(h.port.calls[1]!.state.cases as object)).toEqual(['c1']);
  });

  it('never sends a passport, Emirates ID, IBAN or date of birth (J1-J8)', async () => {
    const h = harness(GOOD, { settings: LIVE });
    await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    const payload = JSON.stringify(h.port.calls);
    expect(leaks(payload)).toEqual([]);
    expect(payload).not.toContain('CN-1234567'); // J8 sees markers, not values
  });

  it('live: a banded payload, values copied by the code', async () => {
    const h = harness(GOOD, { settings: LIVE });
    const out = await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    expect(out.status).toBe('live');
    if (out.status !== 'live') return;
    const s = out.suggestions;
    expect(s.readsAs).toEqual({
      line: 'Trade licence - STRONG',
      text: 'Trade licence',
      band: 'strong',
    });
    expect(s.kind).toEqual({ value: 'pending_doc', band: 'strong' });
    expect(s.bank).toEqual({ code: 'RAK', name: 'RAKBANK', band: 'strong' });
    expect(s.fields.licenceNo).toEqual({ value: 'CN-1234567', band: 'strong' });
    expect(s.fields.expiry?.band).toBe('possible');
    expect(s.cases).toEqual({
      suggestedCaseId: CASE_RAK,
      close: false,
      candidates: [
        {
          caseId: CASE_RAK,
          caseNumber: 'TC-26-00001-RAK',
          bankCode: 'RAK',
          band: 'strong',
          reason: 'This case still needs this document',
        },
      ],
    });
    expect(s.flags).toEqual(
      expect.arrayContaining([
        { code: 'incomplete', band: 'possible' },
        { code: 'info_needs_action', band: 'strong', level: 2 },
      ])
    );
    expect(s.flags.map((f) => f.code)).not.toContain('company_differs');
    // the J4 row stores the case id the code mapped, never text
    const j4 = h.recorded.find((r) => r.question_id === 'j4_case');
    expect(j4?.answer).toBe(CASE_RAK);
    expect(j4?.band_shown).toBe('strong');
    expect(JSON.stringify(h.recorded)).not.toContain('Kite');
  });

  it('top two cases close: both listed, none suggested', async () => {
    const h = harness(
      (call) =>
        'j1_kind' in call.questions
          ? { j2_bank: { choice: 'none_stated', p: 0.9 } }
          : {
              j4_case: {
                choice: 'c1',
                p: 0.48,
                runnerUp: { key: 'c2', p: 0.45 },
              },
            },
      { settings: LIVE }
    );
    const out = await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    if (out.status !== 'live') throw new Error(out.status);
    expect(out.suggestions.cases.suggestedCaseId).toBeNull();
    expect(out.suggestions.cases.close).toBe(true);
    expect(out.suggestions.cases.candidates.map((c) => c.caseId)).toEqual([
      CASE_RAK,
      CASE_ENBD,
    ]);
  });

  it('"close" compares cases only, not the no-match option', async () => {
    const h = harness(
      (call) =>
        'j1_kind' in call.questions
          ? { j2_bank: { choice: 'none_stated', p: 0.9 } }
          : {
              j4_case: {
                choice: 'c1',
                p: 0.62,
                runnerUp: { key: 'none', p: 0.36 },
              },
            },
      { settings: LIVE }
    );
    const out = await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    if (out.status !== 'live') throw new Error(out.status);
    expect(out.suggestions.cases.close).toBe(false);
    expect(out.suggestions.cases.suggestedCaseId).toBe(CASE_RAK);
    expect(out.suggestions.cases.candidates[0]?.band).toBe('possible');
  });

  it('Strong for the wrong case is still not filed', async () => {
    const h = harness(
      (call) =>
        'j1_kind' in call.questions
          ? { j2_bank: { choice: 'none_stated', p: 0.9 } }
          : { j4_case: { choice: 'c2', p: 0.99 } },
      { settings: LIVE }
    );
    const out = await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    if (out.status !== 'live') throw new Error(out.status);
    // Jev is sure of the ENBD case; it stays a suggestion
    expect(out.suggestions.cases.suggestedCaseId).toBe(CASE_ENBD);
    // the only writes are the judgment log: nothing filed, linked or moved
    expect(new Set(h.calls)).toEqual(
      new Set(['settings', 'itemInput', 'record'])
    );
  });

  it('Jev down: no suggestions, the failure is logged, no second request', async () => {
    const h = harness(() => 'TIMEOUT', { settings: LIVE });
    expect(await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM)).toEqual({
      status: 'unavailable',
      reason: 'TIMEOUT',
    });
    expect(h.port.calls).toHaveLength(1);
    expect(h.recorded.every((r) => r.error_code === 'TIMEOUT')).toBe(true);
    expect(h.recorded.every((r) => r.band === 'none' && !r.answer)).toBe(true);
  });

  it('a demoted Strong is shown as Possible', async () => {
    const h = harness(GOOD, {
      settings: {
        ...LIVE,
        demoted: [
          {
            questionId: 'j3_doc_type',
            questionVersion: 'qs-desk-judge-v1',
            bankCode: '*',
          },
        ],
      },
    });
    const out = await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    if (out.status !== 'live') throw new Error(out.status);
    expect(out.suggestions.readsAs?.line).toBe('Trade licence - POSSIBLE');
    const row = h.recorded.find((r) => r.question_id === 'j3_doc_type');
    expect(row).toMatchObject({ band: 'strong', band_shown: 'possible' });
  });

  it('no text layer: the text questions are not asked', async () => {
    const h = harness(GOOD, { settings: LIVE });
    h.deps.itemText = async () => ({
      readable: false,
      firstPage: '',
      firstPages: '',
    });
    await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    const first = Object.keys(h.port.calls[0]!.questions);
    expect(first).not.toContain('j7_legible');
    expect(first).not.toContain('j5_same_entity');
    expect(Object.keys(h.port.calls[1]?.questions ?? {})).not.toContain(
      'j8_licence_no'
    );
  });

  it('J9: an earlier version of the slot is compared as a hint', async () => {
    const h = harness(
      (call) =>
        'j1_kind' in call.questions
          ? {
              j2_bank: { choice: 'RAK', p: 0.96 },
              j3_doc_type: { choice: 'trade_licence', p: 0.97 },
            }
          : { j9_rescan_v1: 0.95 },
      {
        settings: LIVE,
        versions: [
          {
            versionKey: 'v1',
            storageBucket: 'case-files',
            storagePath: 'x/y.pdf',
            mime: 'application/pdf',
          },
        ],
      }
    );
    const out = await judgeItem(h.deps, ACTOR, ACCOUNT, ITEM);
    if (out.status !== 'live') throw new Error(out.status);
    expect(out.suggestions.flags).toContainEqual({
      code: 'possible_rescan',
      band: 'strong',
    });
    const row = h.recorded.find((r) => r.question_id === 'j9_rescan');
    expect(row).toMatchObject({ sub_key: 'v1', answer: 'yes' });
  });
});
