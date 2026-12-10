import { AiError } from '@/lib/ai/types';
import {
  normalizeUsage,
  providerHttpError,
  toNetworkError,
} from '@/lib/ai/providers/shared';
import type { ModelStep, StepRequest, ToolModel, Turn } from './types';

const URL = 'https://api.anthropic.com/v1/messages';
const VERSION = '2023-06-01';

/** Our turns as Anthropic messages (tool results ride in a user turn). */
export function toAnthropicMessages(turns: Turn[]): unknown[] {
  return turns.map((t) => {
    if (t.role === 'user') return { role: 'user', content: t.text };
    if (t.role === 'assistant')
      return {
        role: 'assistant',
        content: [
          ...(t.text ? [{ type: 'text', text: t.text }] : []),
          ...t.calls.map((c) => ({
            type: 'tool_use',
            id: c.id,
            name: c.name,
            input: c.args && typeof c.args === 'object' ? c.args : {},
          })),
        ],
      };
    return {
      role: 'user',
      content: t.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: r.callId,
        content: r.content,
        is_error: r.isError,
      })),
    };
  });
}

export function anthropicBody(model: string, req: StepRequest): unknown {
  return {
    model,
    system: req.system,
    max_tokens: req.maxTokens,
    messages: toAnthropicMessages(req.turns),
    ...(req.tools.length
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
          })),
        }
      : {}),
  };
}

interface Block {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

export function parseAnthropicStep(data: unknown): ModelStep {
  const d = (data ?? {}) as {
    content?: Block[];
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const blocks = Array.isArray(d.content) ? d.content : [];
  const text = blocks
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim();
  const calls = blocks.flatMap((b) =>
    b.type === 'tool_use' &&
    typeof b.id === 'string' &&
    typeof b.name === 'string'
      ? [{ id: b.id, name: b.name, args: b.input ?? {} }]
      : []
  );
  if (!text && calls.length === 0)
    throw new AiError('Anthropic returned an empty response.', {
      code: 'empty_response',
    });
  return {
    text,
    calls,
    usage: normalizeUsage({
      prompt: d.usage?.input_tokens,
      completion: d.usage?.output_tokens,
    }),
  };
}

export function anthropicToolModel(apiKey: string, model: string): ToolModel {
  return {
    provider: 'anthropic',
    model,
    async step(req) {
      let res: Response;
      try {
        res = await fetch(URL, {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': VERSION,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(anthropicBody(model, req)),
          signal: AbortSignal.timeout(req.timeoutMs),
        });
      } catch (err) {
        throw toNetworkError(err);
      }
      if (!res.ok) throw await providerHttpError('Anthropic', res);
      return parseAnthropicStep(await res.json().catch(() => null));
    },
  };
}
