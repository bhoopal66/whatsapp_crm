/**
 * The assistant loop: ask the model, run the tools it calls through the
 * guarded router, feed results back, stop at an answer or a cap.
 *
 * The model never sees a confirmation nonce and cannot approve anything:
 * it only reaches `router.execute`. Every call is rate limited, loop
 * checked and audited by the guard behind the router. A tool result is
 * capped and handed over as data; a refusal is a short word, not an
 * explanation of what the caller may not see.
 */
import type { AiUsage } from '@/lib/ai/types';
import type { AssistContext } from './guard';
import type { ModelToolRouter } from './router';
import { FINAL_STEP_SUFFIX } from './prompt';
import type { ModelStep, ToolDef, ToolModel, Turn } from './model/types';

export const MAX_STEPS = 6;
export const RESULT_CHAR_CAP = 6_000;
export const QUESTION_MAX_CHARS = 2_000;

export interface RunOptions {
  model: ToolModel;
  router: ModelToolRouter;
  ctx: AssistContext;
  system: string;
  tools: ToolDef[];
  question: string;
  /** Earlier turns of this conversation: plain text only. */
  history?: Turn[];
  maxSteps?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export type StopReason = 'answer' | 'step_cap' | 'limit' | 'needs_confirmation';

export interface RunResult {
  answer: string;
  stoppedBy: StopReason;
  steps: number;
  /** What was called and how it ended (no arguments, no results). */
  calls: { tool: string; status: string }[];
  usage: AiUsage | null;
  /** Set with stoppedBy 'needs_confirmation': the action waiting for a person. */
  pending?: { pendingId: string; tool: string };
}

/** Denials that mean "stop calling tools", not "try something else". */
const STOP_REASONS = new Set([
  'CALL_CAP',
  'RATE_LIMITED',
  'RATE_STATE_UNAVAILABLE',
  'AUDIT_UNAVAILABLE',
  'CIRCUIT_OPEN',
]);

const CONFIRM_ANSWER =
  'This needs your confirmation before anything is changed. Nothing has been done yet.';

const LIMIT_ANSWER =
  'I have to stop here: the assistant hit a safety limit. Try again in a minute, or ask a narrower question.';

function addUsage(a: AiUsage | null, b: AiUsage | null): AiUsage | null {
  if (!b) return a;
  if (!a) return b;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

function cap(json: string): string {
  return json.length <= RESULT_CHAR_CAP
    ? json
    : `${json.slice(0, RESULT_CHAR_CAP)}… [truncated]`;
}

export async function runAssistant(opts: RunOptions): Promise<RunResult> {
  const maxSteps = opts.maxSteps ?? MAX_STEPS;
  const turns: Turn[] = [
    ...(opts.history ?? []),
    { role: 'user', text: opts.question.slice(0, QUESTION_MAX_CHARS) },
  ];
  const calls: RunResult['calls'] = [];
  let usage: AiUsage | null = null;

  for (let step = 1; step <= maxSteps; step++) {
    const last = step === maxSteps;
    const s: ModelStep = await opts.model.step({
      system: last ? opts.system + FINAL_STEP_SUFFIX : opts.system,
      turns,
      tools: last ? [] : opts.tools,
      maxTokens: opts.maxTokens ?? 1024,
      timeoutMs: opts.timeoutMs ?? 30_000,
    });
    usage = addUsage(usage, s.usage);

    if (s.calls.length === 0 || last) {
      return {
        answer: s.text || LIMIT_ANSWER,
        stoppedBy: s.calls.length === 0 ? 'answer' : 'step_cap',
        steps: step,
        calls,
        usage,
      };
    }

    turns.push({ role: 'assistant', text: s.text, calls: s.calls });
    const results = [];
    let stop = false;
    for (const c of s.calls) {
      const r = await opts.router.execute(opts.ctx, {
        tool: c.name,
        args: c.args,
      });
      calls.push({ tool: c.name, status: r.status });
      // A write waits for a person. The run ends here: the model is not
      // told how to confirm, and nothing after this call in the step runs.
      if (r.status === 'needs_confirmation')
        return {
          answer: CONFIRM_ANSWER,
          stoppedBy: 'needs_confirmation',
          steps: step,
          calls,
          usage,
          pending: { pendingId: r.pendingId, tool: c.name },
        };
      if (r.status === 'ok') {
        results.push({
          callId: c.id,
          name: c.name,
          content: cap(JSON.stringify(r.result ?? null)),
          isError: false,
        });
      } else {
        const content =
          r.status === 'denied' ? `Denied: ${r.reason}` : `Error: ${r.message}`;
        results.push({ callId: c.id, name: c.name, content, isError: true });
        if (r.status === 'denied' && STOP_REASONS.has(r.reason)) stop = true;
      }
    }
    turns.push({ role: 'tool', results });
    if (stop)
      return {
        answer: LIMIT_ANSWER,
        stoppedBy: 'limit',
        steps: step,
        calls,
        usage,
      };
  }
  // Unreachable: the last step always returns.
  return {
    answer: LIMIT_ANSWER,
    stoppedBy: 'step_cap',
    steps: maxSteps,
    calls,
    usage,
  };
}
