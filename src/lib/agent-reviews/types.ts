/**
 * Agent reviews (migration 403): the shapes the screen and the routes
 * share, and the database's refusal codes. Pure, browser-safe.
 */
import type { CallCoaching, CallInsights } from '@/lib/call-analysis/report';

export const REVIEWS_PER_AGENT = 3;
export const NEW_AGENT_DAYS = 30;
export const REVIEW_NOTES_MAX = 4000;

export interface NewAgent {
  user_id: string;
  name: string | null;
  role: string;
  joined_at: string;
  window_ends_at: string;
  reviews: number;
  can_review: boolean;
}

export interface CandidateCall {
  id: string;
  happened_at: string;
  direction: string;
  talk_seconds: number | null;
}

export interface CandidateChat {
  id: string;
  happened_at: string;
  agent_messages: number;
}

export interface Candidates {
  calls: CandidateCall[];
  chats: CandidateChat[];
  window_starts_at: string;
  reviews: number;
}

export interface AgentReview {
  id: string;
  agent_id: string;
  reviewer_id: string;
  kind: 'call' | 'chat';
  call_id: string | null;
  conversation_id: string | null;
  happened_at: string;
  insights: CallInsights | null;
  ai_coaching: CallCoaching | null;
  ai_score: number | null;
  reviewer_score: number;
  reviewer_notes: string;
  words_removed_at: string | null;
  created_at: string;
}

export interface ReviewAccess {
  can_review: boolean;
  sees_all: boolean;
}

/** agent_review_create's refusals → HTTP status. */
export const REVIEW_REFUSALS: Record<string, number> = {
  not_team_leader: 403,
  not_new_agent: 409,
  quota_reached: 409,
  already_reviewed: 409,
  not_agents_conversation: 404,
  bad_score: 400,
  bad_target: 400,
};

export function reviewRefusal(message: string | undefined): string | null {
  if (!message) return null;
  return Object.prototype.hasOwnProperty.call(REVIEW_REFUSALS, message)
    ? message
    : null;
}
