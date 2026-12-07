// A call analysis in the public API: snake_case insights, and coaching
// only when the key may have it (calls:coaching, never about its own
// creator, the app's "an agent never sees their own score").
import { describe, expect, it } from 'vitest';

import { apiCallAnalysis, keyMaySeeCoaching } from './call-analysis';

const ROW = {
  insights: {
    sentiment: { overall: 'positive', summary: 'Warm, then keen.' },
    keyPhrases: ['salary transfer'],
    painPoints: ['high fees at current bank'],
    opportunities: ['credit card'],
    competitorMentions: ['ADCB'],
    engagement: { level: 'high', summary: 'Asked many questions.' },
    nextSteps: [{ owner: 'us', action: 'Send the offer', when: 'by Thursday' }],
  },
  coaching: {
    score: 7,
    strengths: ['Clear'],
    improvements: ['Ask for the close'],
  },
  locale: 'en',
  created_at: '2026-12-07T08:00:00+00:00',
};

describe('apiCallAnalysis', () => {
  it('answers insights in snake_case, without coaching by default', () => {
    expect(apiCallAnalysis(ROW, false)).toEqual({
      insights: {
        sentiment: { overall: 'positive', summary: 'Warm, then keen.' },
        key_phrases: ['salary transfer'],
        pain_points: ['high fees at current bank'],
        opportunities: ['credit card'],
        competitor_mentions: ['ADCB'],
        engagement: { level: 'high', summary: 'Asked many questions.' },
        next_steps: [
          { owner: 'us', action: 'Send the offer', when: 'by Thursday' },
        ],
      },
      coaching: null,
      coaching_included: false,
      locale: 'en',
      analysed_at: '2026-12-07T08:00:00+00:00',
    });
  });

  it('adds coaching when allowed', () => {
    expect(apiCallAnalysis(ROW, true)).toMatchObject({
      coaching: {
        score: 7,
        strengths: ['Clear'],
        improvements: ['Ask for the close'],
      },
      coaching_included: true,
    });
  });

  it('answers null for unreadable insights', () => {
    expect(apiCallAnalysis({ ...ROW, insights: 'garbage' }, true)).toBeNull();
  });
});

describe('keyMaySeeCoaching', () => {
  const base = {
    scopes: ['calls:transcripts', 'calls:coaching'],
    createdBy: 'admin',
    callAgent: 'sara',
  };
  it('needs calls:coaching', () => {
    expect(keyMaySeeCoaching(base)).toBe(true);
    expect(keyMaySeeCoaching({ ...base, scopes: ['calls:transcripts'] })).toBe(
      false
    );
  });
  it('never about the key creator’s own call, nor without a creator', () => {
    expect(keyMaySeeCoaching({ ...base, callAgent: 'admin' })).toBe(false);
    expect(keyMaySeeCoaching({ ...base, createdBy: null })).toBe(false);
  });
});
