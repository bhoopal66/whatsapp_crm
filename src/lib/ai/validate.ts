import { generateReply } from './generate';
import {
  AiError,
  providerTakesKey,
  type AiConfig,
  type AiProvider,
} from './types';

const KEY_PROMPT: Record<AiProvider, string> = {
  openai: 'Enter an OpenAI key',
  anthropic: 'Enter an Anthropic key',
  deepseek: 'Enter a DeepSeek key',
  openrouter: 'Enter an OpenRouter key',
  // Never shown: Ollama takes no key, so nothing stored is reused for it.
  ollama: 'Ollama needs no key',
};

/**
 * A stored key is only ever sent to the provider it was entered for:
 * an OpenAI key must never reach DeepSeek (whose data stays in China),
 * nor a DeepSeek key OpenAI. So a save or test that names another
 * provider and brings no new key is refused before the stored key is
 * decrypted. Returns the refusal, or null when the stored key may be
 * used (same provider, or nothing stored).
 */
export function storedKeyProviderRefusal(
  requested: AiProvider,
  storedProvider: string | null | undefined
): string | null {
  // Ollama uses no stored key at all (418), so none is reused for it.
  if (!providerTakesKey(requested)) return null;
  if (!storedProvider || storedProvider === requested) return null;
  return KEY_PROMPT[requested];
}

/**
 * Cheap liveness + auth check: one tiny generation against the
 * configured provider/model with the caller's key. Throws `AiError`
 * (invalid_key / rate_limited / network / timeout) on failure, resolves
 * on success; a cut-off answer is one, the key and model work. Used by the settings "Test key" button and before
 * persisting a config — the same "verify before save" discipline the
 * WhatsApp config uses with Meta.
 */
export async function validateAiCredentials(config: AiConfig): Promise<void> {
  try {
    await generateReply({
      config,
      systemPrompt:
        'You are a connectivity check. Reply with the single word: OK.',
      messages: [{ role: 'user', content: 'ping' }],
    });
  } catch (err) {
    if (err instanceof AiError && err.code === 'truncated') return;
    throw err;
  }
}

/** Longest model id accepted for a tier (migration 077). */
export const MAX_MODEL_ID_LENGTH = 200;

/** The migration-077 (and 079) columns a settings save may write. */
export interface AiAgentV2Settings {
  model_small?: string | null;
  model_large?: string | null;
  model_routing?: boolean;
  pause_on_agent_reply?: boolean;
  auto_resume_minutes?: number | null;
  guardrail_retry?: boolean;
  /** Migration 079: answer on every connected number. */
  reply_on_all_numbers?: boolean;
  /** Migration 081: how the bot answers. */
  answer_mode?: 'generate' | 'approved';
  approved_min_score?: number;
  /** Null = the sensitive-data check is off. */
  sensitive_data_reply?: string | null;
  /** Migration 396: null = a keyword hand-over sends the hand-off message. */
  escalation_message?: string | null;
  /** Migration 432: null = off, else 5..1440 minutes of waiting. */
  owner_draft_minutes?: number | null;
  /** Migration 439: the reply proof checklist's switch. */
  reply_proof?: boolean;
  /** Migration 439: null = no length rule, else 10..500 words. */
  reply_proof_max_words?: number | null;
  /** Migration 439: null = no question rule, else 0..5 questions. */
  reply_proof_max_questions?: number | null;
}

/** Longest sensitive-data reply accepted (migration 081). */
export const MAX_SENSITIVE_DATA_REPLY_LENGTH = 1000;

/** Longest escalation message accepted (migration 396; as the hand-off message). */
export const MAX_ESCALATION_MESSAGE_LENGTH = 1000;

const V2_BOOLEANS = [
  'model_routing',
  'pause_on_agent_reply',
  'guardrail_retry',
  'reply_on_all_numbers',
  'reply_proof',
] as const;

/** Migration 439's limits: [key, lowest, highest] (the table CHECKs). */
const PROOF_LIMITS = [
  ['reply_proof_max_words', 10, 500],
  ['reply_proof_max_questions', 0, 5],
] as const;

/**
 * Validate the AI agent v2 fields of a config save. Each is optional:
 * an absent key is left out of `values`, so a partial save leaves the
 * stored value alone. Tier models are trimmed and blank means null
 * ("use `model`"); auto_resume_minutes is null or an integer in the
 * 5..10080 the database CHECK allows, owner_draft_minutes (432) null
 * or an integer in 5..1440.
 */
export function parseAiAgentV2Settings(
  body: Record<string, unknown>
): { ok: true; values: AiAgentV2Settings } | { ok: false; error: string } {
  const values: AiAgentV2Settings = {};

  for (const key of ['model_small', 'model_large'] as const) {
    if (!(key in body)) continue;
    const raw = body[key];
    if (raw !== null && typeof raw !== 'string') {
      return { ok: false, error: `${key} must be a string or null` };
    }
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length > MAX_MODEL_ID_LENGTH) {
      return {
        ok: false,
        error: `${key} must be at most ${MAX_MODEL_ID_LENGTH} characters`,
      };
    }
    values[key] = trimmed || null;
  }

  for (const key of V2_BOOLEANS) {
    if (!(key in body)) continue;
    const raw = body[key];
    if (typeof raw !== 'boolean') {
      return { ok: false, error: `${key} must be true or false` };
    }
    values[key] = raw;
  }

  if ('auto_resume_minutes' in body) {
    const raw = body.auto_resume_minutes;
    if (raw === null) {
      values.auto_resume_minutes = null;
    } else if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < 5 ||
      raw > 10080
    ) {
      return {
        ok: false,
        error:
          'auto_resume_minutes must be a whole number of minutes from 5 to 10080, or null to never resume',
      };
    } else {
      values.auto_resume_minutes = raw;
    }
  }

  if ('owner_draft_minutes' in body) {
    const raw = body.owner_draft_minutes;
    if (raw === null) {
      values.owner_draft_minutes = null;
    } else if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < 5 ||
      raw > 1440
    ) {
      return {
        ok: false,
        error:
          'owner_draft_minutes must be a whole number of minutes from 5 to 1440, or null for off',
      };
    } else {
      values.owner_draft_minutes = raw;
    }
  }

  for (const [key, lo, hi] of PROOF_LIMITS) {
    if (!(key in body)) continue;
    const raw = body[key];
    if (raw === null) {
      values[key] = null;
    } else if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < lo ||
      raw > hi
    ) {
      return {
        ok: false,
        error: `${key} must be a whole number from ${lo} to ${hi}, or null for no limit`,
      };
    } else {
      values[key] = raw;
    }
  }

  if ('answer_mode' in body) {
    const raw = body.answer_mode;
    if (raw !== 'generate' && raw !== 'approved') {
      return {
        ok: false,
        error: 'answer_mode must be "generate" or "approved"',
      };
    }
    values.answer_mode = raw;
  }

  if ('approved_min_score' in body) {
    const raw = body.approved_min_score;
    if (
      typeof raw !== 'number' ||
      !Number.isFinite(raw) ||
      raw < 0.5 ||
      raw > 0.99
    ) {
      return {
        ok: false,
        error: 'approved_min_score must be a number from 0.5 to 0.99',
      };
    }
    values.approved_min_score = raw;
  }

  if ('sensitive_data_reply' in body) {
    const raw = body.sensitive_data_reply;
    if (raw !== null && typeof raw !== 'string') {
      return {
        ok: false,
        error: 'sensitive_data_reply must be a string or null',
      };
    }
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length > MAX_SENSITIVE_DATA_REPLY_LENGTH) {
      return {
        ok: false,
        error: `sensitive_data_reply must be at most ${MAX_SENSITIVE_DATA_REPLY_LENGTH} characters`,
      };
    }
    values.sensitive_data_reply = trimmed || null;
  }

  if ('escalation_message' in body) {
    const raw = body.escalation_message;
    if (raw !== null && typeof raw !== 'string') {
      return {
        ok: false,
        error: 'escalation_message must be a string or null',
      };
    }
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length > MAX_ESCALATION_MESSAGE_LENGTH) {
      return {
        ok: false,
        error: `escalation_message must be at most ${MAX_ESCALATION_MESSAGE_LENGTH} characters`,
      };
    }
    values.escalation_message = trimmed || null;
  }

  return { ok: true, values };
}
