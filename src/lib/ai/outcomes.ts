// ============================================================
// AI agent v2 vocabulary (migration 077).
//
// The SQL CHECKs on `ai_reply_events.tier` / `.route_source` and
// `conversations.ai_paused_reason` mirror the first three unions —
// change one, change both. `ai_last_outcome` / `ai_reply_events.outcome`
// carry no CHECK on purpose: AI_DISPATCH_OUTCOMES is the source of truth.
// ============================================================

/** Which model tier answered: `standard` is the config's own `model`. */
export type AiReplyTier = 'small' | 'standard' | 'large';

/** What picked the tier: TypeSafe (Jev), the local heuristic, or no routing. */
export type AiRouteSource = 'jev' | 'heuristic' | 'fixed';

/** Why `conversations.ai_autoreply_disabled` is set. */
export type AiPausedReason = 'take_over' | 'agent_reply' | 'handoff';

/**
 * `conversations.ai_pending_draft_source` (432, CHECKed there): TypeSafe
 * held the bot's reply (077), or the chat's owner left the customer
 * waiting. NULL in the row (a pre-432 or restored draft) reads as 'hold'.
 */
export type AiDraftSource = 'hold' | 'owner_wait';

export const AI_DISPATCH_OUTCOMES = [
  /** The bot sent a reply. */
  'replied',
  /** The bot handed the chat to a person (a gate or the model). */
  'handed_off',
  /** TypeSafe held the draft; it waits on the chat for a person. */
  'held_for_review',
  /** The message arrived on a number the bot does not answer. */
  'skipped_number',
  /** A Flow or automation consumed the message. */
  'skipped_automation',
  /** The chat is assigned to a person. */
  'skipped_assigned',
  /** The bot is paused on this chat (take over, agent reply, hand-off). */
  'skipped_paused',
  /** Campaign-only mode, and the chat did not come from a campaign. */
  'skipped_campaign_only',
  /** The provider or the per-chat pace refused the call. */
  'skipped_rate_limited',
  /** A newer customer message took over this dispatch. */
  'skipped_superseded',
  /** Another dispatch claimed the last reply slot first. */
  'skipped_cap_race',
  /** The message reached us over an hour after it was written (its number was down). */
  'skipped_late',
  /** Nothing to answer (no text, AI off, nothing new). */
  'skipped_nothing',
  /** The dispatch failed. */
  'error',
  /** 432: the AI wrote a draft for a chat's owner. */
  'owner_draft_written',
  /** 432: no owner draft was written (the reason is in the detail). */
  'owner_draft_skipped',
  /** 432: writing the owner draft failed. */
  'owner_draft_failed',
] as const;

/**
 * 432: an `owner_draft_*` outcome belongs to the owner-draft job, not to a
 * bot dispatch, so the AI activity screen leaves it out of its counts.
 */
export function isOwnerDraftOutcome(outcome: string): boolean {
  return outcome.startsWith('owner_draft_');
}

/** The result of one auto-reply dispatch. */
export type AiDispatchOutcome = (typeof AI_DISPATCH_OUTCOMES)[number];

/**
 * Choices for the settings select, in minutes: never, 30 min, 1 h,
 * 4 h, 12 h, 24 h. Inside the 5..10080 the database allows.
 */
export const AUTO_RESUME_CHOICES: readonly (number | null)[] = [
  null,
  30,
  60,
  240,
  720,
  1440,
];
