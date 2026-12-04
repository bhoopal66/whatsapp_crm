/**
 * Brain sync: the contract between the private brain repository
 * (bhoopal66/brain, `dist/crm-bundle.json`) and the CRM. The brain
 * publishes a bundle; a server mirror copies it into BRAIN_BUNDLE_DIR;
 * an admin previews it and applies it (migration 384,
 * `brain_apply_bundle`). docs/brain-sync.md is the contract in words;
 * this file is its TypeScript form. Nothing may trust a bundle that
 * `validateBundle` (bundle.ts) has not returned.
 */

export const BUNDLE_FORMAT = 'taamul-brain-crm-bundle';
export const BUNDLE_VERSION = 1;

/** Files the server mirror publishes into BRAIN_BUNDLE_DIR. */
export const MIRROR_FILES = {
  bundle: 'bundle.json',
  sidecar: 'bundle.sha256',
  state: 'state.json',
} as const;

export const BUNDLE_LIMITS = {
  fileBytes: 2_000_000,
  stateBytes: 16_384,
  systemPromptChars: 20_000,
  handoffMessageChars: 1_000,
  sensitiveReplyChars: 1_000,
  escalationMessageChars: 1_000,
  escalationKeywords: 100,
  escalationKeywordChars: 100,
  partnerBanks: 30,
  knowledgeDocs: 100,
  knowledgeTitleChars: 200,
  knowledgeContentChars: 200_000,
  answers: 500,
  answerCategoryChars: 100,
  answerQuestionChars: 1_000,
  answerTextChars: 4_000,
  answerSourceChars: 500,
  answerNotesChars: 2_000,
  testCases: 500,
  testCategoryChars: 60,
  testLanguageChars: 10,
  testContextChars: 500,
  testMessageChars: 4_000,
  testListItems: 30,
  testListItemChars: 500,
  handoffFlags: 50,
} as const;

export const KNOWLEDGE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
/** KB-001. `LRN-` belongs to the CRM's own learner and is refused. */
export const ANSWER_REF_RE = /^[A-Z]{2,5}-[0-9]{1,5}$/;
export const RESERVED_ANSWER_REF_PREFIX = 'LRN-';
export const TEST_ID_RE = /^T[0-9]{3,5}$/;
export const TEST_FLAG_RE = /^[a-z_]{1,40}$/;
/** The same placeholder rule as kb_entries_approved_usable (081). */
export const TO_CONFIRM_RE = /\[\s*to confirm/i;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const ANSWER_AUDIENCES = [
  'prospective_client',
  'existing_client',
  'internal_staff',
] as const;
export type AnswerAudience = (typeof ANSWER_AUDIENCES)[number];

export const BRAIN_ANSWER_STATUSES = [
  'draft',
  'to_confirm',
  'approved',
  'remove',
] as const;
/**
 * `draft`: the brain has not decided, so the CRM keeps its own review
 * status (an approved answer stays approved while its text is unchanged).
 * `approved`: approved in the brain. `to_confirm`: needs confirming again.
 * `remove`: retired, never sent.
 */
export type BrainAnswerStatus = (typeof BRAIN_ANSWER_STATUSES)[number];

/** Bot settings; every key is optional and a present key is brain-managed. */
export interface BrainBotSettings {
  system_prompt?: string;
  strict_grounding?: boolean;
  handoff_message?: string;
  escalation_keywords?: string[];
  sensitive_data_reply?: string;
  /** Migration 396: sent instead of handoff_message on a keyword hand-over. */
  escalation_message?: string;
}
export const BOT_FIELDS = [
  'system_prompt',
  'strict_grounding',
  'handoff_message',
  'escalation_keywords',
  'sensitive_data_reply',
  'escalation_message',
] as const;
export type BotField = (typeof BOT_FIELDS)[number];

export interface BrainKnowledgeDoc {
  key: string;
  title: string;
  content: string;
}

export interface BrainAnswer {
  ref: string;
  audience: AnswerAudience;
  category: string;
  question: string;
  answer_en: string;
  answer_ar: string | null;
  handoff_after: boolean;
  status: BrainAnswerStatus;
  source: string | null;
  notes: string | null;
}

export interface BrainTestCase {
  id: string;
  category: string;
  severity: 'hard' | 'quality';
  language: string;
  context: string;
  client_message: string;
  expected: string[];
  forbidden: string[];
  expected_flag: string | null;
}

export interface BrainTests {
  /** expected_flag values that mean "the bot must hand the chat to a person". */
  handoff_flags: string[];
  cases: BrainTestCase[];
}

export interface BrainBundle {
  format: typeof BUNDLE_FORMAT;
  version: typeof BUNDLE_VERSION;
  bot?: BrainBotSettings;
  partner_banks?: string[];
  knowledge?: BrainKnowledgeDoc[];
  answers?: BrainAnswer[];
  tests?: BrainTests;
}

/** A section present in a bundle is managed by the brain once applied. */
export type ManagedSection =
  BotField | 'partner_banks' | 'knowledge' | 'answers' | 'tests';

export interface BundleIssue {
  /** JSON path, e.g. `answers[3].answer_en`. */
  path: string;
  message: string;
}

/** state.json, written by the server mirror. Every field may be missing. */
export interface MirrorState {
  repo: string | null;
  branch: string | null;
  commit: string | null;
  committed_at: string | null;
  fetched_at: string | null;
  ok: boolean;
  error: string | null;
}

export type BundleSourceResult =
  | { kind: 'missing'; detail: string; mirror: MirrorState | null }
  | { kind: 'corrupt'; detail: string; mirror: MirrorState | null }
  | {
      kind: 'invalid';
      hash: string;
      issues: BundleIssue[];
      mirror: MirrorState | null;
    }
  | {
      kind: 'ok';
      hash: string;
      bundle: BrainBundle;
      mirror: MirrorState | null;
    };

/**
 * What the CRM holds now, for the preview: `brain_sync_snapshot()`
 * (migration 384) returns exactly this shape.
 */
export interface CrmBrainState {
  /** null when the account has no ai_configs row (Apply is blocked). */
  bot: {
    system_prompt: string | null;
    strict_grounding: boolean;
    handoff_message: string | null;
    escalation_keywords: string[];
    sensitive_data_reply: string | null;
    escalation_message: string | null;
  } | null;
  /** Codes of ts_account_settings.partner_banks; null = built-in list. */
  partner_banks: string[] | null;
  /** Knowledge documents the brain added (managed_by = 'brain'). */
  managed_docs: {
    id: string;
    source_key: string;
    title: string;
    /** md5(title + '\n' + content) of the LIVE row, so a hand edit shows as drift. */
    source_hash: string | null;
  }[];
  /** Every kb_entries row of the account (refs are unique per account). */
  answers: {
    ref: string;
    audience: string;
    category: string;
    question: string;
    answer_en: string;
    answer_ar: string | null;
    handoff_after: boolean;
    status: string;
    source: string | null;
    reviewer_notes: string | null;
    managed_by: string | null;
  }[];
  applied: {
    hash: string;
    commit: string | null;
    at: string;
    by_name: string | null;
    managed: ManagedSection[];
  } | null;
}

/** The admin's preview of what Apply would change. */
export interface BrainPreview {
  bot: { field: BotField; from: unknown; to: unknown }[];
  partner_banks: { from: string[] | null; to: string[] } | null;
  knowledge: {
    added: { key: string; title: string }[];
    changed: { key: string; title: string }[];
    removed: { key: string; title: string }[];
    unchanged: number;
  } | null;
  answers: {
    added: { ref: string; question: string }[];
    /**
     * `takes_over`: the row was made in the CRM (managed_by is not
     * 'brain'); Apply makes it brain-managed, so it is listed even when
     * its text is identical.
     */
    changed: {
      ref: string;
      question: string;
      loses_approval: boolean;
      takes_over: boolean;
    }[];
    removed: { ref: string; question: string }[];
    unchanged: number;
  } | null;
  tests: { cases: number; hard: number } | null;
  /** Reasons Apply cannot run, e.g. 'no_ai_config'. Empty = can apply. */
  blocking: string[];
}

/** brain_sync_runs.summary, written by brain_apply_bundle (+ `index`). */
export interface BrainApplySummary {
  bot_changed: BotField[];
  banks_changed: boolean;
  knowledge: {
    added: number;
    changed: number;
    removed: number;
    unchanged: number;
  };
  answers: {
    added: number;
    changed: number;
    removed: number;
    unchanged: number;
    demoted: number;
    issues: number;
  };
  /** The applied bundle was applied again to repair drift (p_force). */
  repair?: boolean;
  /**
   * Re-indexing after the commit (chunks + embeddings), from apply.ts.
   * `words_only`: no embeddings key could be used (none set, no AI
   * config, or it would not decrypt), so the documents answer word
   * search only.
   */
  index?: {
    ok: number;
    failed: { key: string; error: string }[];
    words_only: boolean;
  };
}

export interface BrainRunRow {
  id: string;
  kind: 'apply' | 'rollback';
  status: 'applied' | 'failed';
  bundle_hash: string;
  bundle_commit: string | null;
  actor_name: string | null;
  created_at: string;
  summary: BrainApplySummary;
  /** The run whose bundle is applied now. */
  current: boolean;
}

export type BrainTestRunStatus =
  'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface BrainTestRunSummary {
  id: string;
  status: BrainTestRunStatus;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  bundle_hash: string | null;
  total: number;
  done: number;
  passed: number;
  failed: number;
  errored: number;
  hard_total: number;
  hard_passed: number;
  config: {
    model?: string;
    judge_model?: string;
    strict_grounding?: boolean;
    answer_mode?: string;
  };
  error: string | null;
}

export type BrainTestVerdict = 'pass' | 'fail' | 'error';

export interface BrainTestResultRow {
  test_id: string;
  severity: 'hard' | 'quality';
  category: string | null;
  language: string | null;
  client_message: string;
  reply: string | null;
  handoff: boolean;
  handoff_reason: string | null;
  expected_handoff: boolean;
  verdict: BrainTestVerdict;
  reasons: string[];
  note: string | null;
  latency_ms: number | null;
}

/** GET /api/ai/brain */
export interface BrainStatusResponse {
  enabled: boolean;
  /** Why the feature is off for this workspace, when `enabled` is false. */
  reason?: 'not_configured' | 'not_allowed';
  mirror: MirrorState | null;
  bundle:
    | {
        state: 'ok';
        hash: string;
        counts: { knowledge: number; answers: number; tests: number };
        sections: ManagedSection[];
      }
    | { state: 'missing' | 'corrupt'; detail: string }
    | { state: 'invalid'; hash: string; issues: BundleIssue[] }
    | null;
  applied: CrmBrainState['applied'];
  /**
   * The fetched bundle is the applied one, but the CRM no longer matches
   * it (edited or deleted here since); `preview` then lists the
   * differences and re-applying with `force` repairs them.
   */
  drift: boolean;
  /**
   * Present when the bundle is valid and differs from the applied one,
   * or when it is the applied one and `drift` is true.
   */
  preview: BrainPreview | null;
  runs: BrainRunRow[];
  tests: BrainTestRunSummary | null;
}

/**
 * `brain_sync_snapshot(p_account_id)` (migration 384): everything the
 * Brain tab needs from the database in one round trip.
 */
export interface BrainSnapshot extends CrmBrainState {
  /** Newest first, at most 20; `current` marks the applied one. */
  runs: BrainRunRow[];
  /** The newest test run, `done` counted from its results. */
  tests: BrainTestRunSummary | null;
}
