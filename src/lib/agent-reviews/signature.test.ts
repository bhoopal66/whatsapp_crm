import { describe, expect, it } from 'vitest';

import { parseCallAnalysis } from '@/lib/call-analysis/report';

import { signAnalysis, verifyAnalysis } from './signature';

const KEY = 'k'.repeat(64);
const NOW = Date.UTC(2026, 11, 6, 9, 0, 0);
const SUBJECT = {
  userId: 'u-leader',
  accountId: 'acct',
  agentId: 'u-agent',
  kind: 'call' as const,
  targetId: 'call-1',
};
const ANALYSIS = parseCallAnalysis(
  JSON.stringify({
    painPoints: ['Fees'],
    coaching: { score: 6, strengths: [], improvements: ['Listen'] },
  })
)!;

describe('the analysis pass', () => {
  const pass = signAnalysis(SUBJECT, ANALYSIS, NOW, KEY)!;

  it('admits the report it was made for, normalised', () => {
    const out = verifyAnalysis(SUBJECT, ANALYSIS, pass, NOW + 1000, KEY);
    expect(out?.coaching?.score).toBe(6);
  });

  it('refuses a report whose score or words were changed', () => {
    const higher = {
      ...ANALYSIS,
      coaching: { ...ANALYSIS.coaching!, score: 10 },
    };
    expect(verifyAnalysis(SUBJECT, higher, pass, NOW, KEY)).toBeNull();
    const words = {
      ...ANALYSIS,
      insights: { ...ANALYSIS.insights, painPoints: ['x'] },
    };
    expect(verifyAnalysis(SUBJECT, words, pass, NOW, KEY)).toBeNull();
  });

  it.each([
    ['another person', { userId: 'u-other' }],
    ['another workspace', { accountId: 'acct-2' }],
    ['another agent', { agentId: 'u-2' }],
    ['another conversation', { targetId: 'call-2' }],
    ['another kind', { kind: 'chat' as const }],
  ])('refuses it for %s', (_, change) => {
    expect(
      verifyAnalysis({ ...SUBJECT, ...change }, ANALYSIS, pass, NOW, KEY)
    ).toBeNull();
  });

  it('refuses it once expired, from another key, or malformed', () => {
    expect(
      verifyAnalysis(SUBJECT, ANALYSIS, pass, NOW + 3 * 3_600_000, KEY)
    ).toBeNull();
    expect(
      verifyAnalysis(SUBJECT, ANALYSIS, pass, NOW, 'j'.repeat(64))
    ).toBeNull();
    expect(verifyAnalysis(SUBJECT, ANALYSIS, 'nope', NOW, KEY)).toBeNull();
    expect(verifyAnalysis(SUBJECT, ANALYSIS, undefined, NOW, KEY)).toBeNull();
  });

  it('cannot be made without a key', () => {
    expect(signAnalysis(SUBJECT, ANALYSIS, NOW, '')).toBeNull();
  });
});
