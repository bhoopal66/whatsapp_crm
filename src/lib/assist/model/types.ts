/**
 * The assistant's model port: one tool-calling step against a provider.
 * Provider-neutral so `run.ts` (the loop) is tested with a scripted
 * model and the HTTP adapters only translate shapes.
 */
import type { AiUsage } from '@/lib/ai/types';

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema of the arguments (an object schema). */
  inputSchema: Record<string, unknown>;
}

export interface ModelCall {
  id: string;
  name: string;
  args: unknown;
}

export interface ToolResultMsg {
  callId: string;
  name: string;
  /** JSON text of the result, or a short refusal. */
  content: string;
  isError: boolean;
}

export type Turn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ModelCall[] }
  | { role: 'tool'; results: ToolResultMsg[] };

export interface ModelStep {
  text: string;
  calls: ModelCall[];
  usage: AiUsage | null;
}

export interface StepRequest {
  system: string;
  turns: Turn[];
  tools: ToolDef[];
  maxTokens: number;
  timeoutMs: number;
}

export interface ToolModel {
  readonly provider: 'openai' | 'anthropic';
  readonly model: string;
  step(req: StepRequest): Promise<ModelStep>;
}
