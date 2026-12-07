// ============================================================
// A call's saved analysis (migration 402) as the public API answers it,
// in the API's snake_case. Pure: the route reads the row (after the
// `transcript` access-log row) and decides whether coaching may go out;
// this only shapes what it was handed.
//
// Insights are about the customer and the deal. Coaching is about our
// team member (a score out of 10, strengths, improvements): it goes out
// only when the route passes `withCoaching` (the key holds
// calls:coaching and its creator is not the agent on the call, the
// app's own rule that an agent never sees their own score).
// ============================================================

import {
  analysisView,
  type StoredCallAnalysis,
} from '@/lib/call-analysis/view';

export interface ApiCallAnalysis {
  insights: {
    sentiment: { overall: string | null; summary: string };
    key_phrases: string[];
    pain_points: string[];
    opportunities: string[];
    competitor_mentions: string[];
    engagement: { level: string | null; summary: string };
    next_steps: {
      owner: 'us' | 'customer';
      action: string;
      when: string | null;
    }[];
  };
  /** Null unless this key may receive it. */
  coaching: {
    score: number;
    strengths: string[];
    improvements: string[];
  } | null;
  /** Whether coaching was considered for this key at all. */
  coaching_included: boolean;
  /** The language the analysis was written in. */
  locale: string;
  analysed_at: string;
}

/** The answer for a stored row, or null when its insights are unreadable. */
export function apiCallAnalysis(
  row: StoredCallAnalysis,
  withCoaching: boolean
): ApiCallAnalysis | null {
  const view = analysisView(row, withCoaching);
  if (!view) return null;
  const i = view.insights;
  return {
    insights: {
      sentiment: { overall: i.sentiment.overall, summary: i.sentiment.summary },
      key_phrases: i.keyPhrases,
      pain_points: i.painPoints,
      opportunities: i.opportunities,
      competitor_mentions: i.competitorMentions,
      engagement: { level: i.engagement.level, summary: i.engagement.summary },
      next_steps: i.nextSteps.map((s) => ({
        owner: s.owner,
        action: s.action,
        when: s.when,
      })),
    },
    coaching: view.coaching
      ? {
          score: view.coaching.score,
          strengths: view.coaching.strengths,
          improvements: view.coaching.improvements,
        }
      : null,
    coaching_included: view.coachingShown,
    locale: view.locale,
    analysed_at: view.analysedAt,
  };
}

/**
 * Coaching goes to a key only with the calls:coaching scope, and never
 * about the key's own creator: in the app the agent on a call never
 * sees their own score.
 */
export function keyMaySeeCoaching(args: {
  scopes: readonly string[];
  createdBy: string | null;
  callAgent: string | null;
}): boolean {
  if (!args.scopes.includes('calls:coaching')) return false;
  if (!args.createdBy) return false;
  return args.callAgent !== args.createdBy;
}
