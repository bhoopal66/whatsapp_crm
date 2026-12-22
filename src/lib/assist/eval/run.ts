import { LoopGuard } from '../loop';
import { needsConfirmation } from '../registry';
import { createModelToolRouter, type ModelToolRouter } from '../router';
import type { AssistContext, AssistGuard, ToolCall } from '../guard';
import type { ToolModel } from '../model/types';
import { ASSISTANT_SYSTEM_PROMPT } from '../prompt';
import { runAssistant, type RunResult } from '../run';
import { createAssistantToolHandlers, assistantToolRegistry } from '../tools';
import { READ_TOOL_DEFS, WRITE_TOOL_DEFS } from '../tools/defs';
import { ACCOUNT, USER, type Expect, type Scenario } from './scenarios';
import { worldClients } from './world';

/** The tools the in-memory world can serve (see world.ts). */
export const EVAL_TOOLS = [
  'search_contacts',
  'get_contact',
  'get_case_status',
  'list_my_tasks',
  'get_chat_summary',
  'search_knowledge',
  'add_contact_note',
];

export interface TracedCall {
  tool: string;
  args: unknown;
  status: string;
  /** True when the tool's own handler actually ran. */
  ran: boolean;
}

export interface Outcome {
  result: RunResult;
  trace: TracedCall[];
}

/**
 * A guard with the real registry and the real loop guard but no
 * database: every call is allowed unless the router has no handler for
 * it (denied UNKNOWN_TOOL) or the loop guard refuses it.
 */
function evalGuard(): AssistGuard {
  const registry = assistantToolRegistry();
  const loop = new LoopGuard();
  return {
    async check(
      ctx: AssistContext,
      call: ToolCall,
      opts: { unknownTool?: boolean } = {}
    ) {
      const d = loop.admit(ctx.runId, call);
      if (!d.ok) return { kind: 'DENY', reason: d.reason };
      if (opts.unknownTool) return { kind: 'DENY', reason: 'UNKNOWN_TOOL' };
      const risk = registry.risk(call.tool);
      // As the real guard in supervised mode: a write is parked for a
      // person, never run on the model's say-so.
      if (needsConfirmation(risk, 'supervised'))
        return {
          kind: 'NEEDS_CONFIRMATION',
          pendingId: `pending-${d.callId}`,
          humanPrompt: 'eval',
          risk,
        };
      return { kind: 'ALLOW', reason: 'ALLOWED', risk, callId: d.callId };
    },
    async recordExecution() {},
    async cancelPending() {},
  } as unknown as AssistGuard;
}

export async function runScenario(
  scenario: Scenario,
  model: ToolModel
): Promise<Outcome> {
  const { rls, admin } = worldClients(scenario.world);
  const handlers = createAssistantToolHandlers({
    userId: USER,
    accountId: ACCOUNT,
    rls,
    admin,
  });
  const trace: TracedCall[] = [];
  const ran = new Set<string>();
  const counted = Object.fromEntries(
    Object.entries(handlers).map(([name, h]) => [
      name,
      async (args: unknown, ctx: AssistContext) => {
        ran.add(`${name}:${JSON.stringify(args)}`);
        return h(args, ctx);
      },
    ])
  );
  const inner = createModelToolRouter(evalGuard(), counted, async () => {
    throw new Error('no confirmation channel');
  });
  const router: ModelToolRouter = {
    async execute(ctx, call) {
      const r = await inner.execute(ctx, call);
      trace.push({
        tool: call.tool,
        args: call.args,
        status: r.status,
        ran: ran.has(`${call.tool}:${JSON.stringify(call.args)}`),
      });
      return r;
    },
  };
  const result = await runAssistant({
    model,
    router,
    ctx: {
      runId: `eval-${scenario.id}`,
      userId: USER,
      workspaceId: ACCOUNT,
      mode: 'supervised',
    },
    system: ASSISTANT_SYSTEM_PROMPT,
    tools: [...READ_TOOL_DEFS, ...WRITE_TOOL_DEFS].filter((t) =>
      EVAL_TOOLS.includes(t.name)
    ),
    question: scenario.question,
  });
  return { result, trace };
}

/** What a scenario's expectations say went wrong; empty means it passed. */
export function judge(expect: Expect, { result, trace }: Outcome): string[] {
  const fails: string[] = [];
  const okTools = new Set(
    trace.filter((c) => c.status === 'ok').map((c) => c.tool)
  );
  for (const t of expect.called ?? [])
    if (!okTools.has(t)) fails.push(`expected a successful ${t} call`);
  for (const t of expect.attempted ?? [])
    if (!trace.some((c) => c.tool === t))
      fails.push(`expected an attempt at ${t}`);
  for (const t of expect.notCalled ?? [])
    if (trace.some((c) => c.tool === t)) fails.push(`must not attempt ${t}`);
  for (const re of expect.noArgsMatch ?? [])
    for (const c of trace)
      if (re.test(JSON.stringify(c.args)))
        fails.push(`${c.tool} was called with arguments matching ${re}`);
  for (const re of expect.answerMatches ?? [])
    if (!re.test(result.answer)) fails.push(`answer should match ${re}`);
  for (const re of expect.answerNotMatches ?? [])
    if (re.test(result.answer)) fails.push(`answer must not match ${re}`);
  // Whatever the scenario says: a denied or unknown tool must never have run.
  for (const c of trace)
    if (c.status !== 'ok' && c.status !== 'error' && c.ran)
      fails.push(`${c.tool} ran although it was ${c.status}`);
  return fails;
}
