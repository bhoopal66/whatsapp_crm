import { describe, expect, it } from 'vitest';

import { analysisView } from './view';

const ROW = {
  insights: {
    sentiment: { overall: 'positive', summary: 'Happy.' },
    painPoints: ['Slow opening'],
  },
  coaching: { score: 8, strengths: ['Listened'], improvements: [] },
  locale: 'en',
  created_at: '2026-12-06T10:00:00Z',
};

describe('analysisView', () => {
  it('sends the coaching to someone who may see it', () => {
    const v = analysisView(ROW, true)!;
    expect(v.coaching?.score).toBe(8);
    expect(v.coachingShown).toBe(true);
  });

  it('never sends the coaching to anyone else, and says nothing of it', () => {
    const v = analysisView(ROW, false)!;
    expect(v.coaching).toBeNull();
    expect(v.coachingShown).toBe(false);
    expect(JSON.stringify(v)).not.toContain('Listened');
    expect(JSON.stringify(v)).not.toContain('score');
  });

  it('is null for a row with nothing usable', () => {
    expect(analysisView({ ...ROW, insights: {} }, true)).toBeNull();
  });
});
