import { describe, expect, it } from 'vitest';

import {
  adoptableKind,
  parseJudgeResponse,
  parsePrecision,
  precisionSummary,
  toCaseSuggestions,
  trayCaseBadges,
} from './judge-ui';

const live = {
  status: 'live',
  suggestions: {
    readsAs: {
      line: 'Trade licence - STRONG',
      text: 'Trade licence',
      band: 'strong',
    },
    kind: { value: 'pending_doc', band: 'possible' },
    docType: {
      docKey: 'trade_licence',
      label: 'Trade licence',
      band: 'strong',
    },
    cases: {
      suggestedCaseId: 'c1',
      close: false,
      candidates: [
        {
          caseId: 'c1',
          caseNumber: 'TC-26-00001-RAK',
          bankCode: 'RAK',
          band: 'strong',
          reason: 'by reference',
        },
        {
          caseId: 'c2',
          caseNumber: null,
          bankCode: 'RAK',
          band: null,
          reason: '',
        },
      ],
    },
    flags: [
      { code: 'company_differs', band: 'possible' },
      { code: 'bogus', band: 'strong' },
    ],
  },
};

describe('parseJudgeResponse', () => {
  it('shows nothing unless the answer is live', () => {
    for (const s of ['off', 'shadow', 'unavailable'])
      expect(parseJudgeResponse({ status: s })).toEqual({ status: 'none' });
    expect(parseJudgeResponse(null)).toEqual({ status: 'none' });
    expect(parseJudgeResponse({ status: 'live' })).toEqual({ status: 'none' });
  });
  it('parses a live answer and drops unknown flags', () => {
    const r = parseJudgeResponse(live);
    if (r.status !== 'live') throw new Error('not live');
    expect(r.suggestions.readsAs?.line).toBe('Trade licence - STRONG');
    expect(r.suggestions.flags.map((f) => f.code)).toEqual(['company_differs']);
  });
});

describe('toCaseSuggestions', () => {
  it('lists only banded candidates and never selects one', () => {
    const r = parseJudgeResponse(live);
    if (r.status !== 'live') throw new Error('not live');
    const list = toCaseSuggestions(r.suggestions);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ caseId: 'c1', band: 'strong' });
    expect(JSON.stringify(list)).not.toContain('suggestedCaseId');
  });
});

describe('adoptableKind', () => {
  it('offers only the three real kinds', () => {
    expect(adoptableKind('info')).toBe('info');
    expect(adoptableKind('not_case_related')).toBeNull();
    expect(adoptableKind(null)).toBeNull();
  });
});

describe('precision', () => {
  it('sums rows into one line', () => {
    const rows = parsePrecision({
      rows: [
        { strongTotal: 50, strongCorrect: 49, precision: 0.98, demoted: false },
        { strongTotal: 50, strongCorrect: 40, precision: 0.8, demoted: true },
      ],
    });
    expect(precisionSummary(rows)).toEqual({
      total: 100,
      correct: 89,
      percent: 89,
      demoted: 1,
    });
    expect(precisionSummary([]).percent).toBeNull();
  });
});

describe('trayCaseBadges (the Tray tab, 250)', () => {
  it('badges only banded cases, never a selection', () => {
    const r = parseJudgeResponse({
      ...live,
      suggestions: { ...live.suggestions, trayId: 't1', kind: null },
    });
    if (r.status !== 'live') throw new Error('not live');
    const b = trayCaseBadges(r.suggestions);
    expect([...b.entries()]).toEqual([
      ['c1', { band: 'strong', reason: 'by reference' }],
    ]);
    expect(trayCaseBadges(null).size).toBe(0);
  });
  it('a close call badges both cases alike', () => {
    const r = parseJudgeResponse({
      status: 'live',
      suggestions: {
        ...live.suggestions,
        cases: {
          suggestedCaseId: null,
          close: true,
          candidates: [
            {
              caseId: 'a',
              caseNumber: 'A',
              bankCode: 'RAK',
              band: 'possible',
              reason: 'x',
            },
            {
              caseId: 'b',
              caseNumber: 'B',
              bankCode: 'ENBD',
              band: 'possible',
              reason: 'y',
            },
          ],
        },
      },
    });
    if (r.status !== 'live') throw new Error('not live');
    const b = trayCaseBadges(r.suggestions);
    expect(b.get('a')?.band).toBe('possible');
    expect(b.get('b')?.band).toBe('possible');
  });
});
