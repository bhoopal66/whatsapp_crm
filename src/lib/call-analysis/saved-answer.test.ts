import { describe, expect, it } from 'vitest';

import { savedAnalysisFrom } from './saved-answer';
import type { CallAnalysisView } from './view';

const view = { analysedAt: '2026-12-06T09:00:00.000Z' } as CallAnalysisView;

describe('savedAnalysisFrom', () => {
  it('returns the saved report', () => {
    expect(savedAnalysisFrom(true, { status: 'done', analysis: view })).toBe(
      view
    );
  });

  it("is null for 'none', so the previous call's report is cleared", () => {
    expect(savedAnalysisFrom(true, { status: 'none' })).toBeNull();
  });

  it('is null for a failed answer or a done answer without a report', () => {
    expect(
      savedAnalysisFrom(false, { status: 'done', analysis: view })
    ).toBeNull();
    expect(savedAnalysisFrom(true, { status: 'done' })).toBeNull();
  });
});
