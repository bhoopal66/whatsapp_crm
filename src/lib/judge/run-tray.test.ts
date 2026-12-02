// judgeTray (migration 250): the 247 judgments over a TRAY document, with
// the same limits. The item path's own tests (run.test.ts) are unchanged.
import { describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG } from '@/lib/typesafe/config';
import { makeSim } from '@/lib/typesafe/test-helpers';

import { DEFAULT_SETTINGS, type JudgeSettings } from './bands';
import { fakeJudge, type FakeScript } from './fake';
import { createJevPort } from './jev';
import type { JudgePort } from './port';
import { JUDGE_TRAY_QS_VERSION } from './questions';
import { judgeTray, type TrayRunDeps } from './run';
import type { JudgmentRow, TrayInput, VersionFile } from './store';
import { leaks, PII, PII_TEXT } from './test-fixtures';
import type { DocText } from './text';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const ACTOR = '00000000-0000-4000-8000-0000000000b1';
const TRAY = '00000000-0000-4000-8000-0000000000e1';
const CASE_RAK = '00000000-0000-4000-8000-0000000000d1';
const CASE_ENBD = '00000000-0000-4000-8000-0000000000d2';

const INPUT: TrayInput = {
  tray: {
    id: TRAY,
    reason: 'many_cases',
    documentKind: 'document',
    mime: 'application/pdf',
    caption: `licence for the bank, urgent please. EID ${PII.eid}`,
    originalName: `licence ${PII.passport}.pdf`,
    storageBucket: null,
    storagePath: null,
    mediaUrl: 'https://x.invalid/storage/v1/object/public/chat-media/a.pdf',
  },
  candidateBanks: ['RAK', 'ENBD'],
  banks: [
    { code: 'ENBD', name: 'Emirates NBD' },
    { code: 'RAK', name: 'RAKBANK' },
  ],
  checklists: {
    RAK: [{ docKey: 'trade_licence', label: 'Trade licence' }],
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
    input?: TrayInput;
    port?: 'none' | JudgePort;
    versions?: VersionFile[];
  } = {}
) {
  const calls: string[] = [];
  const recorded: JudgmentRow[] = [];
  const port = fakeJudge(script);
  const deps: TrayRunDeps = {
    port:
      opts.port === 'none'
        ? null
        : typeof opts.port === 'object'
          ? opts.port
          : port,
    store: {
      settings: async () => {
        calls.push('settings');
        return { ...DEFAULT_SETTINGS, ...opts.settings };
      },
      trayInput: async () => {
        calls.push('trayInput');
        return opts.input ?? INPUT;
      },
      trayVersions: async () => {
        calls.push('trayVersions');
        return opts.versions ?? [];
      },
      recordTray: async (_a, _t, rows) => {
        calls.push('recordTray');
        recorded.push(...rows);
        return rows.length;
      },
    },
    trayText: async () => TEXT,
    versionText: async () => TEXT,
  };
  return { deps, calls, recorded, port };
}

const LIVE = { enabled: true, mode: 'live' as const };

/** Request 1 is the one with J3 in it (a tray document is never asked J1). */
const GOOD: FakeScript = (call) => {
  const q = call.questions;
  if ('j3_doc_type' in q)
    return {
      j3_doc_type: { choice: 'trade_licence', p: 0.97 },
      j5_same_entity: 0.96,
      j7_legible: 0.97,
      j7_complete: 0.9,
      j10_action: 0.92,
      j10_urgency: 2,
    };
  return {
    j4_case: { choice: 'c1', p: 0.95 },
    j8_licence_no: { choice: 'L1', p: 0.95 },
  };
};

describe('judgeTray', () => {
  it('not configured / off: nothing read, nothing asked', async () => {
    let h = harness(GOOD, { port: 'none' });
    expect(await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY)).toEqual({
      status: 'not_configured',
    });
    expect(h.calls).toEqual([]);
    h = harness(GOOD);
    expect(await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY)).toEqual({
      status: 'off',
    });
    expect(h.calls).toEqual(['settings']);
    expect(h.port.calls).toHaveLength(0);
  });

  it('shadow: stored under the tray version, nothing shown', async () => {
    const h = harness(GOOD, { settings: { enabled: true } });
    const out = await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY);
    expect(out).toEqual({ status: 'shadow', recorded: h.recorded.length });
    expect(h.recorded.length).toBeGreaterThan(5);
    for (const r of h.recorded) {
      expect(r.question_version).toBe(JUDGE_TRAY_QS_VERSION);
      expect(r.mode).toBe('shadow');
      expect(r.band_shown ?? null).toBeNull();
    }
    expect(h.calls).toContain('recordTray');
  });

  it('no J1 or J6; J2 only when no candidate names a bank', async () => {
    let h = harness(GOOD, { settings: LIVE });
    await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY);
    expect(h.port.calls).toHaveLength(2);
    const first = Object.keys(h.port.calls[0]!.questions);
    expect(first).not.toContain('j1_kind');
    expect(first).not.toContain('j6_asked_for');
    expect(first).not.toContain('j2_bank');
    expect(first).toEqual(
      expect.arrayContaining([
        'j3_doc_type',
        'j5_same_entity',
        'j7_legible',
        'j10_action',
      ])
    );
    // the questions speak of a customer's file and caption
    expect(JSON.stringify(h.port.calls[0]!.questions)).toContain(
      'a customer sent to the company on WhatsApp'
    );
    h = harness(GOOD, {
      settings: LIVE,
      input: { ...INPUT, candidateBanks: [], candidates: [] },
    });
    await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY);
    expect(Object.keys(h.port.calls[0]!.questions)).toContain('j2_bank');
  });

  it("J4 over the tray's own candidates; live payload banded, none pre-selected", async () => {
    const h = harness(GOOD, { settings: LIVE });
    const out = await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY);
    if (out.status !== 'live') throw new Error(out.status);
    expect(Object.keys(h.port.calls[1]!.state.cases as object)).toEqual([
      'c1',
      'c2',
    ]);
    const s = out.suggestions;
    expect(s.trayId).toBe(TRAY);
    expect(s.questionVersion).toBe(JUDGE_TRAY_QS_VERSION);
    expect(s.kind).toBeNull();
    expect(s.readsAs?.line).toBe('Trade licence - STRONG');
    expect(s.cases.candidates).toEqual([
      {
        caseId: CASE_RAK,
        caseNumber: 'TC-26-00001-RAK',
        bankCode: 'RAK',
        band: 'strong',
        reason: 'This case still needs this document',
      },
      {
        caseId: CASE_ENBD,
        caseNumber: 'TC-26-00001-ENB',
        bankCode: 'ENBD',
        band: null,
        reason: 'One of the open cases found for this sender',
      },
    ]);
    expect(s.flags).toContainEqual({
      code: 'info_needs_action',
      band: 'strong',
      level: 2,
    });
    const j4 = h.recorded.find((r) => r.question_id === 'j4_case');
    expect(j4?.answer).toBe(CASE_RAK);
    // the only write is the judgment log: nothing filed, linked or dismissed
    expect(new Set(h.calls)).toEqual(
      new Set(['settings', 'trayInput', 'recordTray'])
    );
  });

  it('a close call lists both cases with none suggested', async () => {
    const h = harness(
      (call) =>
        'j4_case' in call.questions
          ? {
              j4_case: {
                choice: 'c1',
                p: 0.47,
                runnerUp: { key: 'c2', p: 0.44 },
              },
            }
          : {},
      { settings: LIVE }
    );
    const out = await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY);
    if (out.status !== 'live') throw new Error(out.status);
    expect(out.suggestions.cases.close).toBe(true);
    expect(out.suggestions.cases.suggestedCaseId).toBeNull();
    expect(out.suggestions.cases.candidates).toHaveLength(2);
    expect(
      out.suggestions.cases.candidates.some((c) => c.band === 'strong')
    ).toBe(false);
  });

  it('masks the caption, the file name and the text before they leave', async () => {
    const h = harness(GOOD, { settings: LIVE });
    await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY);
    const payload = JSON.stringify(h.port.calls);
    expect(leaks(payload)).toEqual([]);
    expect(payload).not.toContain('CN-1234567');
    expect(JSON.stringify(h.recorded)).not.toContain('Kite');
  });

  it('Jev down: unavailable, logged, no second request', async () => {
    const h = harness(() => 'TIMEOUT', { settings: LIVE });
    expect(await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY)).toEqual({
      status: 'unavailable',
      reason: 'TIMEOUT',
    });
    expect(h.port.calls).toHaveLength(1);
    expect(h.recorded.every((r) => r.error_code === 'TIMEOUT')).toBe(true);
  });

  it('no transfer basis: no outbound request for a tray document', async () => {
    const sim = makeSim();
    const port = createJevPort({
      config: { ...DEFAULT_CONFIG, timeoutMs: 200, maxRetries: 1 },
      apiKey: 'k',
      fetch: sim.fetch,
      transfer: async () => false,
    });
    const h = harness(GOOD, { settings: LIVE, port });
    expect(await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY)).toEqual({
      status: 'unavailable',
      reason: 'TRANSFER_REFUSED',
    });
    expect(sim.calls).toHaveLength(0);
    expect(h.recorded.every((r) => r.error_code === 'TRANSFER_REFUSED')).toBe(
      true
    );
  });

  it('J9 compares earlier versions of the single candidate through the tray read', async () => {
    const h = harness(
      (call) =>
        'j3_doc_type' in call.questions
          ? { j3_doc_type: { choice: 'trade_licence', p: 0.97 } }
          : { j9_rescan_v1: 0.95 },
      {
        settings: LIVE,
        input: {
          ...INPUT,
          candidateBanks: ['RAK'],
          candidates: [INPUT.candidates[0]!],
        },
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
    const out = await judgeTray(h.deps, ACTOR, ACCOUNT, TRAY);
    if (out.status !== 'live') throw new Error(out.status);
    expect(h.calls).toContain('trayVersions');
    expect(out.suggestions.flags).toContainEqual({
      code: 'possible_rescan',
      band: 'strong',
    });
    // one bank among the candidates: rows carry it for precision
    expect(h.recorded.every((r) => r.bank_code === 'RAK')).toBe(true);
  });
});
