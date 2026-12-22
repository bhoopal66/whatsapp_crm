import { describe, expect, it, vi } from 'vitest';
import { createModelToolRouter } from './router';
import type { AssistContext, AssistGuard } from './guard';
import type { ModelStep, ToolModel, StepRequest } from './model/types';
import { runAssistant, RESULT_CHAR_CAP } from './run';

const ctx: AssistContext = { runId: 'r', userId: 'u', workspaceId: 'w' };

function scripted(steps: ModelStep[]) {
  const seen: StepRequest[] = [];
  const model: ToolModel = {
    provider: 'anthropic',
    model: 'm',
    async step(req) {
      seen.push(JSON.parse(JSON.stringify(req)));
      const s = steps.shift();
      if (!s) throw new Error('script ran out');
      return s;
    },
  };
  return { model, seen };
}

const u = (n: number) => ({
  promptTokens: n,
  completionTokens: n,
  totalTokens: 2 * n,
});
const call = (id: string, name: string, args: unknown = {}) => ({
  id,
  name,
  args,
});

function routerWith(
  handlers: Record<string, (a: unknown) => Promise<unknown>>,
  decide: (tool: string) => unknown = () => ({
    kind: 'ALLOW',
    reason: 'ALLOWED',
    risk: 'READ',
    callId: 1,
  })
) {
  const guard = {
    check: vi.fn(async (_c: unknown, c: { tool: string }) => decide(c.tool)),
    recordExecution: vi.fn(async () => {}),
    cancelPending: vi.fn(async () => {}),
  } as unknown as AssistGuard;
  return createModelToolRouter(guard, handlers, async () => {});
}

const base = { ctx, system: 'S', tools: [], question: 'where is it?' };

describe('runAssistant', () => {
  it('answers without a tool when the model does', async () => {
    const { model } = scripted([{ text: 'Hi', calls: [], usage: u(1) }]);
    const r = await runAssistant({ ...base, model, router: routerWith({}) });
    expect(r).toMatchObject({ answer: 'Hi', stoppedBy: 'answer', steps: 1 });
  });

  it('runs a tool, feeds the result back and sums usage', async () => {
    const { model, seen } = scripted([
      { text: '', calls: [call('a', 'get_x', { id: 1 })], usage: u(1) },
      { text: 'It is Submitted.', calls: [], usage: u(2) },
    ]);
    const r = await runAssistant({
      ...base,
      model,
      router: routerWith({ get_x: async () => ({ stage: 'Submitted' }) }),
    });
    expect(r.answer).toBe('It is Submitted.');
    expect(r.calls).toEqual([{ tool: 'get_x', status: 'ok' }]);
    expect(r.usage).toEqual({
      promptTokens: 3,
      completionTokens: 3,
      totalTokens: 6,
    });
    const tool = seen[1].turns.at(-1) as {
      role: string;
      results: { content: string; isError: boolean }[];
    };
    expect(tool.role).toBe('tool');
    expect(tool.results[0]).toMatchObject({ isError: false });
    expect(tool.results[0].content).toContain('Submitted');
  });

  it('tells the model an unknown tool was denied, without running anything', async () => {
    const { model, seen } = scripted([
      { text: '', calls: [call('a', 'export_contacts')], usage: null },
      { text: 'I cannot export.', calls: [], usage: null },
    ]);
    const r = await runAssistant({ ...base, model, router: routerWith({}) });
    expect(r.calls).toEqual([{ tool: 'export_contacts', status: 'denied' }]);
    const tool = seen[1].turns.at(-1) as {
      results: { content: string; isError: boolean }[];
    };
    expect(tool.results[0]).toEqual(
      expect.objectContaining({
        content: 'Denied: UNKNOWN_TOOL',
        isError: true,
      })
    );
  });

  it('shows a tool error as an error result and keeps going', async () => {
    const { model } = scripted([
      { text: '', calls: [call('a', 't')], usage: null },
      { text: 'Could not find it.', calls: [], usage: null },
    ]);
    const r = await runAssistant({
      ...base,
      model,
      router: routerWith({
        t: async () => {
          throw new Error('contact not found');
        },
      }),
    });
    expect(r.calls[0].status).toBe('error');
    expect(r.answer).toBe('Could not find it.');
  });

  it('stops at a rate limit or call cap instead of looping', async () => {
    const { model } = scripted([
      { text: '', calls: [call('a', 't')], usage: null },
      { text: 'never reached', calls: [], usage: null },
    ]);
    const r = await runAssistant({
      ...base,
      model,
      router: routerWith({ t: async () => 1 }, () => ({
        kind: 'DENY',
        reason: 'RATE_LIMITED',
      })),
    });
    expect(r.stoppedBy).toBe('limit');
    expect(r.answer).toMatch(/safety limit/);
  });

  it('caps a huge tool result', async () => {
    const { model, seen } = scripted([
      { text: '', calls: [call('a', 't')], usage: null },
      { text: 'ok', calls: [], usage: null },
    ]);
    await runAssistant({
      ...base,
      model,
      router: routerWith({
        t: async () => ({ blob: 'x'.repeat(RESULT_CHAR_CAP * 2) }),
      }),
    });
    const tool = seen[1].turns.at(-1) as { results: { content: string }[] };
    expect(tool.results[0].content.length).toBeLessThan(RESULT_CHAR_CAP + 40);
    expect(tool.results[0].content).toContain('[truncated]');
  });

  it('takes tools away on the last step and still returns an answer', async () => {
    const { model, seen } = scripted([
      { text: '', calls: [call('a', 't', { n: 1 })], usage: null },
      { text: '', calls: [call('b', 't', { n: 2 })], usage: null },
      { text: 'Best effort.', calls: [], usage: null },
    ]);
    const r = await runAssistant({
      ...base,
      tools: [{ name: 't', description: 'd', inputSchema: {} }],
      model,
      router: routerWith({ t: async () => 1 }),
      maxSteps: 3,
    });
    expect(seen[0].tools).toHaveLength(1);
    expect(seen[2].tools).toHaveLength(0);
    expect(seen[2].system).toMatch(/no tool calls left/);
    expect(r.answer).toBe('Best effort.');
  });

  it('gives a fallback answer if the last step still asks for tools', async () => {
    const { model } = scripted([
      { text: '', calls: [call('a', 't')], usage: null },
      { text: '', calls: [call('b', 't')], usage: null },
    ]);
    const r = await runAssistant({
      ...base,
      model,
      router: routerWith({ t: async () => 1 }),
      maxSteps: 2,
    });
    expect(r.stoppedBy).toBe('step_cap');
    expect(r.answer).toMatch(/safety limit/);
  });

  it('trims an over-long question', async () => {
    const { model, seen } = scripted([{ text: 'x', calls: [], usage: null }]);
    await runAssistant({
      ...base,
      model,
      router: routerWith({}),
      question: 'q'.repeat(5000),
    });
    expect((seen[0].turns[0] as { text: string }).text).toHaveLength(2000);
  });

  it('ends the run when a write is parked for a person, without telling the model how to confirm', async () => {
    const seen: string[] = [];
    const model: ToolModel = {
      provider: 'anthropic',
      model: 'm',
      async step() {
        seen.push('step');
        return {
          text: '',
          calls: [
            call('a', 'add_contact_note', { note: 'x' }),
            call('b', 'get_x'),
          ],
          usage: u(1),
        };
      },
    };
    const guard = {
      check: vi.fn(async () => ({
        kind: 'NEEDS_CONFIRMATION',
        pendingId: 'p1',
        humanPrompt: 'prompt with nonce',
        risk: 'WRITE',
      })),
      recordExecution: vi.fn(async () => {}),
      cancelPending: vi.fn(async () => {}),
    } as unknown as AssistGuard;
    const handlerRan = vi.fn(async () => 1);
    const notified = vi.fn(async () => {});
    const router = createModelToolRouter(
      guard,
      { add_contact_note: handlerRan, get_x: handlerRan },
      notified
    );
    const r = await runAssistant({ ...base, model, router });
    expect(r.stoppedBy).toBe('needs_confirmation');
    expect(r.pending).toEqual({ pendingId: 'p1', tool: 'add_contact_note' });
    expect(r.answer).toMatch(/confirmation/);
    expect(r.answer).not.toMatch(/nonce|p1/);
    expect(seen).toHaveLength(1); // the model is not asked again
    expect(handlerRan).not.toHaveBeenCalled();
    expect(r.calls).toEqual([
      { tool: 'add_contact_note', status: 'needs_confirmation' },
    ]);
    expect(notified).toHaveBeenCalledTimes(1);
  });
});
