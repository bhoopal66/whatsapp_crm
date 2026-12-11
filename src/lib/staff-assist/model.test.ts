import { beforeEach, describe, expect, it, vi } from 'vitest';

import { aiRequestTimeoutMs } from '@/lib/ai/defaults';
import type { AiConfig } from '@/lib/ai/types';

const m = vi.hoisted(() => ({
  generateReply: vi.fn(),
  logAiUsage: vi.fn(async () => {}),
  logFailedAiUsage: vi.fn(async () => {}),
}));

vi.mock('@/lib/ai/generate', () => ({ generateReply: m.generateReply }));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: m.logAiUsage,
  logFailedAiUsage: m.logFailedAiUsage,
}));

import {
  FINAL_ROUND_RESERVE_MS,
  MIN_CALL_MS,
  STAFF_ASSIST_BUDGET_MS,
  STEP_CAP_ANSWER,
  TIME_ANSWER,
  staffAssistModel,
  type StaffAssistModelState,
} from './model';
import { FINAL_ROUND_SUFFIX } from './prompt';

const config = {
  provider: 'openai',
  model: 'gpt-test',
} as unknown as AiConfig;
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const CALL = JSON.stringify({
  tool_calls: [{ tool: 'search_contacts', args: { query: 'x' } }],
});
const START = 1_000_000;
const DEADLINE = START + STAFF_ASSIST_BUDGET_MS;

/** A model whose clock reads `DEADLINE - left`. */
function modelWith(left: number, state: StaffAssistModelState) {
  return staffAssistModel({
    config,
    accountId: 'acct',
    admin: {} as never,
    systemPrompt: 'SYSTEM',
    maxRounds: 6,
    priorAssistantTurns: 0,
    deadlineAt: DEADLINE,
    state,
    now: () => DEADLINE - left,
  });
}

const QUESTION = [{ role: 'user' as const, content: 'who called today?' }];
const sent = () =>
  m.generateReply.mock.calls[0][0] as {
    systemPrompt: string;
    timeoutMs: number;
  };

describe('the time budget', () => {
  beforeEach(() => {
    m.generateReply.mockReset();
    m.generateReply.mockResolvedValue({ text: CALL, usage });
  });

  it('keeps tools while there is time, each call clipped to what is left', async () => {
    const state: StaffAssistModelState = { stop: null };
    const out = await modelWith(
      STAFF_ASSIST_BUDGET_MS,
      state
    )({
      messages: QUESTION,
    });
    expect(out.toolCalls).toHaveLength(1);
    expect(state.stop).toBeNull();
    expect(sent().systemPrompt).toBe('SYSTEM');
    expect(sent().timeoutMs).toBe(
      Math.min(aiRequestTimeoutMs(), STAFF_ASSIST_BUDGET_MS)
    );
  });

  it('makes the round the last once the time runs short', async () => {
    const left = FINAL_ROUND_RESERVE_MS - 1;
    const state: StaffAssistModelState = { stop: null };
    const out = await modelWith(left, state)({ messages: QUESTION });
    expect(sent().systemPrompt).toBe('SYSTEM' + FINAL_ROUND_SUFFIX);
    expect(sent().timeoutMs).toBe(Math.min(aiRequestTimeoutMs(), left));
    // Asked for tools anyway: dropped, as on the last round.
    expect(out).toEqual({ text: STEP_CAP_ANSWER, toolCalls: [] });
    expect(state.stop).toBe('step_cap');
  });

  it('starts no call when too little time is left', async () => {
    const state: StaffAssistModelState = { stop: null };
    const out = await modelWith(
      MIN_CALL_MS - 1,
      state
    )({
      messages: QUESTION,
    });
    expect(m.generateReply).not.toHaveBeenCalled();
    expect(out).toEqual({ text: TIME_ANSWER, toolCalls: [] });
    expect(state.stop).toBe('step_cap');
  });

  it('ends without running tools when the call used up the time', async () => {
    let clock = DEADLINE - STAFF_ASSIST_BUDGET_MS;
    m.generateReply.mockImplementation(async () => {
      clock = DEADLINE - (MIN_CALL_MS - 1);
      return { text: CALL, usage };
    });
    const state: StaffAssistModelState = { stop: null };
    const model = staffAssistModel({
      config,
      accountId: 'acct',
      admin: {} as never,
      systemPrompt: 'SYSTEM',
      maxRounds: 6,
      priorAssistantTurns: 0,
      deadlineAt: DEADLINE,
      state,
      now: () => clock,
    });
    const out = await model({ messages: QUESTION });
    expect(out).toEqual({ text: TIME_ANSWER, toolCalls: [] });
    expect(state.stop).toBe('step_cap');
  });
});

describe('rounds', () => {
  beforeEach(() => {
    m.generateReply.mockReset();
    m.generateReply.mockResolvedValue({ text: CALL, usage });
  });

  it("does not count the history's turns as rounds of this run", async () => {
    const history = Array.from({ length: 5 }, (_, i) => [
      { role: 'user' as const, content: `question ${i}` },
      { role: 'assistant' as const, content: `answer ${i}` },
    ]).flat();
    const state: StaffAssistModelState = { stop: null };
    const model = staffAssistModel({
      config,
      accountId: 'acct',
      admin: {} as never,
      systemPrompt: 'SYSTEM',
      maxRounds: 6,
      priorAssistantTurns: 5,
      deadlineAt: DEADLINE,
      state,
      now: () => START,
    });
    const out = await model({ messages: [...history, ...QUESTION] });
    // Round 1 of this run: tools allowed, not the last round.
    expect(sent().systemPrompt).toBe('SYSTEM');
    expect(out.toolCalls).toHaveLength(1);
    expect(state.stop).toBeNull();
  });
});
