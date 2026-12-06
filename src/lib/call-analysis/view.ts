/**
 * What a person is sent of a stored analysis. Pure, so the one rule
 * that matters is tested: the coaching (score and advice about our team
 * member) goes only to someone who may see it, a team leader and up or
 * a call reviewer. Everyone else gets the insights and
 * `coaching: null`, with nothing saying whether there was any.
 */
import {
  type CallCoaching,
  type CallInsights,
  readStoredCoaching,
  readStoredInsights,
} from './report';

export interface StoredCallAnalysis {
  insights: unknown;
  coaching: unknown;
  locale: string;
  created_at: string;
}

export interface CallAnalysisView {
  insights: CallInsights;
  coaching: CallCoaching | null;
  /** Whether this person may see coaching at all (the panel's note). */
  coachingShown: boolean;
  locale: string;
  analysedAt: string;
}

export function analysisView(
  row: StoredCallAnalysis,
  seesCoaching: boolean
): CallAnalysisView | null {
  const insights = readStoredInsights(row.insights);
  if (!insights) return null;
  return {
    insights,
    coaching: seesCoaching ? readStoredCoaching(row.coaching) : null,
    coachingShown: seesCoaching,
    locale: row.locale,
    analysedAt: row.created_at,
  };
}
