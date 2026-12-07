import { describe, expect, it } from 'vitest';

import {
  LIMITS,
  parseCallAnalysis,
  readStoredCoaching,
  readStoredInsights,
} from './report';

const FULL = {
  sentiment: { overall: 'mixed', summary: 'Wary at first, warmer by the end.' },
  keyPhrases: ['need it this week', 'fees are high'],
  painPoints: ['Account opening is slow'],
  opportunities: ['Trade finance'],
  competitorMentions: ['Another bank offered a lower fee'],
  engagement: { level: 'high', summary: 'Asked many questions.' },
  nextSteps: [
    { owner: 'us', action: 'Send the fee schedule', when: 'today' },
    { owner: 'customer', action: 'Share the trade licence', when: null },
  ],
  coaching: {
    score: 7,
    strengths: ['Clear on documents'],
    improvements: ['Ask about volumes earlier'],
  },
};

describe('parseCallAnalysis', () => {
  it('keeps a full, well-formed answer', () => {
    const out = parseCallAnalysis(JSON.stringify(FULL));
    expect(out?.insights.sentiment).toEqual(FULL.sentiment);
    expect(out?.insights.engagement).toEqual(FULL.engagement);
    expect(out?.insights.nextSteps).toEqual(FULL.nextSteps);
    expect(out?.coaching).toEqual(FULL.coaching);
  });

  it('reads the object out of surrounding text and fences', () => {
    const out = parseCallAnalysis(
      'Here you go:\n```json\n' + JSON.stringify(FULL) + '\n```'
    );
    expect(out?.insights.painPoints).toEqual(FULL.painPoints);
  });

  it('is null for no JSON, an array, or nothing found', () => {
    expect(parseCallAnalysis('no idea')).toBeNull();
    expect(parseCallAnalysis('[1,2]')).toBeNull();
    expect(
      parseCallAnalysis('{"keyPhrases": [], "coaching": {"score": 5}}')
    ).toBeNull();
  });

  it('drops values outside the enums instead of guessing', () => {
    const out = parseCallAnalysis(
      JSON.stringify({
        ...FULL,
        sentiment: { overall: 'ecstatic', summary: 'x' },
        engagement: { level: 'extreme', summary: '' },
        nextSteps: [
          { owner: 'bank', action: 'call' },
          { owner: 'us', action: '' },
        ],
      })
    );
    expect(out?.insights.sentiment.overall).toBeNull();
    expect(out?.insights.engagement.level).toBeNull();
    expect(out?.insights.nextSteps).toEqual([]);
  });

  it.each([0, 11, 7.5, '8', null, -1])(
    'gives no coaching for a score of %s',
    (score) => {
      const out = parseCallAnalysis(
        JSON.stringify({ ...FULL, coaching: { ...FULL.coaching, score } })
      );
      expect(out?.coaching).toBeNull();
      expect(out?.insights.keyPhrases.length).toBeGreaterThan(0);
    }
  );

  it('caps lists, clips text, drops duplicates and control characters', () => {
    const many = Array.from({ length: 20 }, (_, i) => `phrase ${i}`);
    const out = parseCallAnalysis(
      JSON.stringify({
        ...FULL,
        keyPhrases: ['Same', 'same', ...many],
        painPoints: ['x'.repeat(500)],
        competitorMentions: ['a\u0000b‮c'],
      })
    )!;
    expect(out.insights.keyPhrases).toHaveLength(LIMITS.keyPhrases);
    expect(out.insights.keyPhrases.filter((p) => /same/i.test(p))).toHaveLength(
      1
    );
    expect(out.insights.painPoints[0].length).toBeLessThanOrEqual(LIMITS.item);
    expect(out.insights.competitorMentions[0]).toBe('a b c');
  });

  it('drops a repeated next step', () => {
    const step = { owner: 'us', action: 'Send the fee schedule', when: null };
    const out = parseCallAnalysis(
      JSON.stringify({
        ...FULL,
        nextSteps: [step, { ...step, action: 'send the FEE schedule' }, step],
      })
    );
    expect(out?.insights.nextSteps).toHaveLength(1);
  });

  it('ignores non-string items', () => {
    const out = parseCallAnalysis(
      JSON.stringify({ ...FULL, opportunities: [1, { a: 1 }, 'Payroll'] })
    );
    expect(out?.insights.opportunities).toEqual(['Payroll']);
  });
});

describe('stored rows', () => {
  it('reads insights and coaching back by the same rules', () => {
    const { coaching, ...insights } = FULL;
    expect(readStoredInsights(insights)?.painPoints).toEqual(FULL.painPoints);
    expect(readStoredCoaching(coaching)).toEqual(FULL.coaching);
    expect(readStoredInsights(null)).toBeNull();
    expect(readStoredCoaching({ score: 99 })).toBeNull();
  });
});
