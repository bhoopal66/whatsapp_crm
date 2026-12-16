// ============================================================
// Shared types for the AI reply assistant (bring-your-own-key).
//
// One small provider-agnostic surface so the inbox draft route and the
// inbound auto-reply bot both talk to `generateReply` without caring
// whether the account is on OpenAI, Anthropic, DeepSeek, OpenRouter or
// a self-hosted Ollama server.
// ============================================================

import type { ReplyProofRules } from './reply-proof';

/** The chat providers an account can pick. The same list is every
 *  provider CHECK in the database (029, 033, 154; 390 added 'deepseek',
 *  418 'openrouter' and 'ollama'): change one, change both.
 *  `provider-parity.test.ts` fails when they differ. */
export const AI_PROVIDERS = [
  'openai',
  'anthropic',
  'deepseek',
  'openrouter',
  'ollama',
] as const;

export type AiProvider = (typeof AI_PROVIDERS)[number];

export function isAiProvider(value: unknown): value is AiProvider {
  return (AI_PROVIDERS as readonly unknown[]).includes(value);
}

/**
 * Whether the provider takes a key from the account (418). Ollama is the
 * workspace's own server, reached at the server's `OLLAMA_BASE_URL` with
 * the server's optional `OLLAMA_API_KEY`: the account enters no key, and
 * a key stored for another provider is never sent to it (its row holds
 * an encrypted empty string).
 */
export function providerTakesKey(provider: AiProvider): boolean {
  return provider !== 'ollama';
}

/** Whose key the embeddings key is (migration 395): OpenAI's own API, or
 *  OpenRouter serving the same OpenAI model. The list is
 *  `ai_configs_embeddings_provider_check`: change one, change both
 *  (`provider-parity.test.ts`). */
export const EMBEDDINGS_PROVIDERS = ['openai', 'openrouter'] as const;

export type EmbeddingsProvider = (typeof EMBEDDINGS_PROVIDERS)[number];

export function isEmbeddingsProvider(
  value: unknown
): value is EmbeddingsProvider {
  return (EMBEDDINGS_PROVIDERS as readonly unknown[]).includes(value);
}

/**
 * Account AI setup, decrypted and ready to use. Produced by
 * `loadAiConfig` — `apiKey` is the plaintext BYO provider key
 * (stored AES-256-GCM-encrypted at rest).
 */
export interface AiConfig {
  /** The workspace, set by loadAiConfig; the AI transfer register
   *  (migration 224) checks calls of a config that carries one. */
  accountId?: string;
  provider: AiProvider;
  model: string;
  apiKey: string;
  systemPrompt: string | null;
  isActive: boolean;
  autoReplyEnabled: boolean;
  /** Only answer conversations stamped by a campaign reply (migration 049). */
  autoReplyCampaignOnly: boolean;
  autoReplyMaxPerConversation: number;
  /** Where auto-reply hands a conversation off when the model bails: an
   *  agent's `auth.users.id`, or null to leave it unassigned (drop into
   *  the shared queue). */
  handoffAgentId: string | null;
  /** Optional OpenAI-compatible key for embeddings. When set, the
   *  knowledge base is embedded and semantic retrieval turns on; when
   *  null, retrieval falls back to lexical full-text search. */
  embeddingsApiKey: string | null;
  /** Whose key `embeddingsApiKey` is (migration 395). Absent = 'openai',
   *  the column's default; `embedTexts` refuses an OpenRouter-shaped key
   *  for OpenAI either way. */
  embeddingsProvider?: EmbeddingsProvider;
  /**
   * Gate 1 (migration 052): words/phrases in the latest customer message
   * that hand the thread to a human before the model is called. Stored
   * lower-cased; see `lib/ai/escalation.ts` for the matching rules.
   */
  escalationKeywords: string[];
  /**
   * Gate 2: minimum cosine similarity (0–1) the best knowledge-base hit
   * must reach for the bot to answer; below it the bot hands off and
   * logs the question as a knowledge gap. Null = gate off.
   */
  retrievalMinScore: number | null;
  /**
   * Gate 3: when true the prompt makes the knowledge base the model's
   * ONLY source of facts (it may still greet / clarify), instead of the
   * default "prefer the excerpts".
   */
  strictGrounding: boolean;
  /**
   * Sent to the customer when a *gate* (keyword, no knowledge, provider
   * error) hands off — the model never saw the message, so without this
   * the customer hears nothing until an agent replies. Null = silent.
   */
  handoffMessage: string | null;
  /**
   * Cheap tier for greetings and small talk (migration 077). Null = use
   * `model`, which is the standard tier.
   */
  modelSmall: string | null;
  /**
   * Premium tier for complex, sensitive or high-value messages. Null =
   * use `model`.
   */
  modelLarge: string | null;
  /** Pick a tier per message; false = every message uses `model`. */
  modelRouting: boolean;
  /** A person's reply in a chat pauses the bot there (a DB trigger). */
  pauseOnAgentReply: boolean;
  /**
   * Minutes after the last agent reply before an `agent_reply` pause
   * lifts; null = never auto-resume.
   */
  autoResumeMinutes: number | null;
  /**
   * When TypeSafe holds a draft, rewrite it once with the large model
   * before a person has to review it.
   */
  guardrailRetry: boolean;
  /**
   * Answer on every connected number (migration 079): each chat on the
   * number the customer wrote to, instead of only the `ai_reply` route.
   */
  replyOnAllNumbers: boolean;
  /**
   * How the bot answers (migration 081): `generate` writes a reply from
   * the knowledge base; `approved` only sends an answer a person has
   * approved, handing the chat over when none fits.
   */
  answerMode: 'generate' | 'approved';
  /** Approved mode: the selection confidence floor, 0.5-0.99. */
  approvedMinScore: number;
  /**
   * Approved mode: what the customer is told when they share sensitive
   * data. `null` = the check is off.
   */
  sensitiveDataReply: string | null;
  /**
   * Migration 396: what an escalation-keyword hand-over sends instead of
   * `handoffMessage`. `null` (or absent) = the hand-off message.
   */
  escalationMessage?: string | null;
  /**
   * Migration 432: minutes a customer waits, from their first unanswered
   * message, in a chat a person owns before the AI writes that person a
   * draft to send, edit or discard (5..1440). `null` (or a database
   * without the column) = off.
   */
  ownerDraftMinutes: number | null;
  /**
   * Migration 439: the reply proof checklist (`reply-proof.ts`) a written
   * auto-reply must pass before it is sent. Absent or null = off.
   */
  replyProof?: ReplyProofRules | null;
}

/** A single conversation turn in the shape both providers accept. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /**
   * The row's `created_at`, when read from the database. Used to bound a
   * burst (`burstTurn`); the providers send role and content only.
   */
  at?: string;
  /**
   * The part of `content` an agent typed for this message (a draft's
   * reply box). Its phone numbers and e-mails are kept when the turn is
   * masked for the provider (`redactMessages`).
   */
  agentText?: string;
}

/**
 * Token counts for one provider call, normalized across OpenAI
 * (`prompt`/`completion`) and Anthropic (`input`/`output`). Null when
 * the provider didn't return usage. Logged to `ai_usage_log`.
 */
export interface AiUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** What the provider says the call cost, in USD micros, when it says
   *  (OpenRouter's `usage.cost`; 0 for the workspace's own Ollama
   *  server, 418). Preferred over the price table by `usageMicros`. */
  costMicros?: number;
}

/** Raw text + usage a provider adapter returns before handoff parsing. */
export interface ProviderResult {
  text: string;
  usage: AiUsage | null;
  /** The provider stopped before the answer was complete (the output
   *  cap, the context window, a refusal or a content filter): the text
   *  is at best the start of one. Callers pass it to `assertComplete`. */
  truncated?: boolean;
}

/** Outcome of a generation call. */
export interface GenerateResult {
  /** The reply text, with any handoff sentinel stripped. */
  text: string;
  /** True when the model asked to hand off to a human (auto-reply mode). */
  handoff: boolean;
  /** Provider token usage for this call, or null when unavailable. */
  usage: AiUsage | null;
}

/**
 * Typed error for every AI failure mode. `status` maps cleanly to an
 * HTTP response in the draft route; `code` lets the UI/tests branch
 * (invalid_key vs rate_limited vs timeout, etc.).
 */
export class AiError extends Error {
  readonly code: string;
  readonly status: number;
  /** Tokens the provider billed for the failed call, when it said. */
  readonly usage: AiUsage | null;
  /**
   * The provider's own words: they name the account's key, organisation
   * and limits, so they are for the admin who sets it up (`adminMessage`),
   * never part of `message`, which any staff member may be shown.
   */
  readonly detail: string | null;
  /** The provider's own HTTP status, when it answered with an error. */
  readonly upstreamStatus: number | null;
  constructor(
    message: string,
    opts: {
      code?: string;
      status?: number;
      usage?: AiUsage | null;
      detail?: string | null;
      upstreamStatus?: number | null;
    } = {}
  ) {
    super(message);
    this.name = 'AiError';
    this.code = opts.code ?? 'ai_error';
    this.status = opts.status ?? 502;
    this.usage = opts.usage ?? null;
    this.detail = opts.detail || null;
    this.upstreamStatus = opts.upstreamStatus ?? null;
  }

  /** For an admin's own settings screen. */
  get adminMessage(): string {
    return this.detail ? `${this.message}: ${this.detail}` : this.message;
  }
}
