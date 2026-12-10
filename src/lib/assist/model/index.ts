import type { AiConfig } from '@/lib/ai/types';
import { anthropicToolModel } from './anthropic';
import { openAiToolModel } from './openai';
import type { ToolModel } from './types';

export type * from './types';

/**
 * The account's own key and standard-tier model, as a tool-calling
 * model. (The assistant uses `model`, not the small or large tier.)
 */
export function createToolModel(config: AiConfig): ToolModel {
  return config.provider === 'anthropic'
    ? anthropicToolModel(config.apiKey, config.model)
    : openAiToolModel(config.apiKey, config.model);
}
