import { AiError } from '@/lib/ai/types';
import {
  normalizeUsage,
  providerHttpError,
  toNetworkError,
} from '@/lib/ai/providers/shared';
import type { ModelStep, StepRequest, ToolModel, Turn } from './types';

const URL = 'https://api.openai.com/v1/chat/completions';

/** Our turns as Chat Completions messages (one `tool` message per result). */
export function toOpenAiMessages(system: string, turns: Turn[]): unknown[] {
  const out: unknown[] = [{ role: 'system', content: system }];
  for (const t of turns) {
    if (t.role === 'user') out.push({ role: 'user', content: t.text });
    else if (t.role === 'assistant')
      out.push({
        role: 'assistant',
        content: t.text || null,
        ...(t.calls.length
          ? {
              tool_calls: t.calls.map((c) => ({
                id: c.id,
                type: 'function',
                function: {
                  name: c.name,
                  arguments: JSON.stringify(c.args ?? {}),
                },
              })),
            }
          : {}),
      });
    else
      for (const r of t.results)
        out.push({ role: 'tool', tool_call_id: r.callId, content: r.content });
  }
  return out;
}

export function openAiBody(model: string, req: StepRequest): unknown {
  return {
    model,
    messages: toOpenAiMessages(req.system, req.turns),
    max_completion_tokens: req.maxTokens,
    ...(req.tools.length
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          })),
        }
      : {}),
  };
}

export function parseOpenAiStep(data: unknown): ModelStep {
  const d = (data ?? {}) as {
    choices?: {
      message?: {
        content?: string | null;
        tool_calls?: {
          id?: string;
          function?: { name?: string; arguments?: string };
        }[];
      };
    }[];
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };
  const msg = d.choices?.[0]?.message;
  const text = typeof msg?.content === 'string' ? msg.content.trim() : '';
  const calls = (msg?.tool_calls ?? []).flatMap((c) => {
    if (typeof c.id !== 'string' || typeof c.function?.name !== 'string')
      return [];
    let args: unknown = {};
    try {
      args = JSON.parse(c.function.arguments || '{}');
    } catch {
      // Not JSON: hand the loop a value the tool's own check refuses.
      args = '__unparseable__';
    }
    return [{ id: c.id, name: c.function.name, args }];
  });
  if (!text && calls.length === 0)
    throw new AiError('OpenAI returned an empty response.', {
      code: 'empty_response',
    });
  return {
    text,
    calls,
    usage: normalizeUsage({
      prompt: d.usage?.prompt_tokens,
      completion: d.usage?.completion_tokens,
      total: d.usage?.total_tokens,
    }),
  };
}

export function openAiToolModel(apiKey: string, model: string): ToolModel {
  return {
    provider: 'openai',
    model,
    async step(req) {
      let res: Response;
      try {
        res = await fetch(URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(openAiBody(model, req)),
          signal: AbortSignal.timeout(req.timeoutMs),
        });
      } catch (err) {
        throw toNetworkError(err);
      }
      if (!res.ok) throw await providerHttpError('OpenAI', res);
      return parseOpenAiStep(await res.json().catch(() => null));
    },
  };
}
