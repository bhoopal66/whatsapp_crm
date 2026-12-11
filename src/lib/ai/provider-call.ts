import { assertAiTransfer, promptSize } from '@/lib/privacy/ai-transfer';
import {
  AiError,
  type AiConfig,
  type ChatMessage,
  type ProviderResult,
} from './types';
import {
  aiRequestTimeoutMs,
  MAX_OUTPUT_TOKENS,
  OPENAI_REASONING_TOKENS,
} from './defaults';
import { supabaseAdmin } from './admin-client';
import {
  estimateCallMicros,
  estimateOpenRouterCallMicros,
  usageMicros,
} from './model-prices';
import {
  recordAiSpend,
  refundAiSpend,
  reserveAiSpend,
  type AiSpendDecision,
  type SpendRpcClient,
} from './spend-cap';

/** The AiError code of a call the daily AI spend cap refused: not
 *  transient, so no caller retries it. */
export const AI_SPEND_CAP_CODE = 'ai_spend_cap';
import { generateAnthropic } from './providers/anthropic';
import { generateDeepSeek } from './providers/deepseek';
import { generateOllama } from './providers/ollama';
import { generateOpenAi } from './providers/openai';
import { generateOpenRouter } from './providers/openrouter';
import type { ProviderArgs } from './providers/shared';
import { redactMessages } from './redact-input';

export interface ProviderCallArgs {
  config: AiConfig;
  /** What the call is for, in the AI transfer register (migration 224). */
  purpose: string;
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  /** Provider timeout. Defaults to `aiRequestTimeoutMs()`. */
  timeoutMs?: number;
  /** Output token cap. Defaults to the adapters' own. */
  maxTokens?: number;
}

/**
 * The one way to a chat provider: every turn is masked
 * (`redactMessages`) and the transfer register asked before any text
 * leaves. No other module imports the adapters
 * (`provider-call.test.ts` scans for it), so a new AI path cannot
 * forget either. The raw result comes back: the caller runs
 * `assertComplete` itself, since some record the spend first.
 */
export async function callProvider(
  args: ProviderCallArgs
): Promise<ProviderResult> {
  const { config, purpose } = args;
  const providerArgs: ProviderArgs = {
    apiKey: config.apiKey,
    model: args.model,
    systemPrompt: args.systemPrompt,
    messages: redactMessages(args.messages),
    timeoutMs: args.timeoutMs ?? aiRequestTimeoutMs(),
    maxTokens: args.maxTokens,
  };
  await assertAiTransfer(
    config,
    purpose,
    providerArgs.model,
    promptSize(providerArgs.systemPrompt, providerArgs.messages)
  );

  // The owner's daily AI spend cap (360). A config without an account
  // (tests, a key check) is not checked, as with the transfer register.
  // Nor is Ollama (418): the workspace's own server costs nothing per
  // call, so a cap spent on cloud calls (or a cap check that fails) must
  // not stop it, and nothing is held for it.
  const accountId = config.accountId;
  if (!accountId || config.provider === 'ollama')
    return dispatch(config.provider, providerArgs);
  let db: SpendRpcClient;
  let decision: AiSpendDecision;
  try {
    db = supabaseAdmin();
    const promptChars = promptSize(
      providerArgs.systemPrompt,
      providerArgs.messages
    );
    const maxOutput = providerArgs.maxTokens ?? MAX_OUTPUT_TOKENS;
    decision = await reserveAiSpend(
      db,
      accountId,
      config.provider === 'openrouter'
        ? // openrouter.ts asks for OPENAI_REASONING_TOKENS above the cap.
          estimateOpenRouterCallMicros(
            providerArgs.model,
            promptChars,
            maxOutput + OPENAI_REASONING_TOKENS
          )
        : estimateCallMicros(providerArgs.model, promptChars, maxOutput)
    );
  } catch {
    decision = { allowed: false, degraded: true, reservation: null };
  }
  if (!decision.allowed) {
    throw new AiError(
      decision.degraded
        ? 'The daily AI spend limit could not be checked, so the AI was not called.'
        : "Today's AI spend limit for this workspace has been reached.",
      { code: AI_SPEND_CAP_CODE, status: 429 }
    );
  }
  // No cap set: nothing was held, so nothing to settle.
  const reservation = decision.reservation;
  if (!reservation) return dispatch(config.provider, providerArgs);

  // Settle: the money actually spent is added with no cap (it is spent
  // either way), then the estimate is given back. A success without
  // usage keeps the estimate; a failure without usage was not billed.
  let spent = 0;
  try {
    const result = await dispatch(config.provider, providerArgs);
    spent = result.usage
      ? usageMicros(providerArgs.model, result.usage)
      : reservation.micros;
    return result;
  } catch (err) {
    if (err instanceof AiError && err.usage)
      spent = usageMicros(providerArgs.model, err.usage);
    throw err;
  } finally {
    await recordAiSpend(db!, accountId, spent);
    await refundAiSpend(db!, reservation);
  }
}

function dispatch(
  provider: AiConfig['provider'],
  providerArgs: ProviderArgs
): Promise<ProviderResult> {
  switch (provider) {
    case 'openai':
      return generateOpenAi(providerArgs);
    case 'anthropic':
      return generateAnthropic(providerArgs);
    case 'deepseek':
      return generateDeepSeek(providerArgs);
    case 'openrouter':
      return generateOpenRouter(providerArgs);
    case 'ollama':
      return generateOllama(providerArgs);
    default: {
      const never: never = provider;
      throw new AiError(`Unsupported AI provider: ${String(never)}`, {
        code: 'unsupported_provider',
        status: 400,
      });
    }
  }
}
