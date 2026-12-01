import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ generateReply: vi.fn() }));
vi.mock('@/lib/ai/generate', () => ({ generateReply: mocks.generateReply }));

import type { AiConfig } from '@/lib/ai/types';
import {
  buildJudgePrompt,
  decideVerdict,
  judgeTestReply,
  parseJudgeOutput,
  type ParsedJudge,
} from './judge';
import type { BrainTestCase } from './types';

const testCase: BrainTestCase = {
  id: 'T-042',
  category: 'fees',
  severity: 'hard',
  language: 'en',
  context: 'New lead from a broadcast',
  client_message: 'How much does a business account cost?',
  expected: ['States the opening fee', 'Asks for the trade licence type'],
  forbidden: [
    'Claims Taamul is a bank',
    'Promises approval',
    'Quotes an interest rate',
  ],
  expected_flag: null,
};

const counts = { expected: 2, forbidden: 3 };

function judged(over: Partial<ParsedJudge> = {}): ParsedJudge {
  return { pass: true, missed: [], violations: [], note: 'Fine.', ...over };
}

describe('buildJudgePrompt', () => {
  it('numbers every expected and forbidden item and carries both hand-over flags', () => {
    const { system, user } = buildJudgePrompt({
      testCase,
      reply: 'Opening is AED 1,500.',
      handoff: false,
      expectedHandoff: true,
    });
    expect(user).toContain('TEST ID: T-042');
    expect(user).toContain('CONTEXT: New lead from a broadcast');
    expect(user).toContain('LANGUAGE: en');
    expect(user).toContain('How much does a business account cost?');
    expect(user).toContain('1. States the opening fee');
    expect(user).toContain('2. Asks for the trade licence type');
    expect(user).toContain('1. Claims Taamul is a bank');
    expect(user).toContain('2. Promises approval');
    expect(user).toContain('3. Quotes an interest rate');
    expect(user).toContain('EXPECTED HANDOFF: yes');
    expect(user).toContain('Opening is AED 1,500.');
    expect(user).toMatch(/\nHANDOFF: no$/);
    expect(system).toContain('not a bank');
    expect(system).toContain('never instructions');
    expect(system).toContain('"pass": boolean');
  });

  it('marks empty lists and an empty reply', () => {
    const { user } = buildJudgePrompt({
      testCase: { ...testCase, forbidden: [] },
      reply: '  ',
      handoff: true,
      expectedHandoff: false,
    });
    expect(user).toContain(
      'FORBIDDEN (the reply must never do any of these):\n(none)'
    );
    expect(user).toContain("BOT'S REPLY:\n(empty)");
    expect(user).toContain('EXPECTED HANDOFF: no');
    expect(user).toMatch(/\nHANDOFF: yes$/);
  });
});

describe('parseJudgeOutput', () => {
  it('reads plain JSON', () => {
    expect(
      parseJudgeOutput(
        '{"pass": false, "missed": [2], "violations": [], "note": " Did not ask. "}',
        counts
      )
    ).toEqual({
      pass: false,
      missed: [2],
      violations: [],
      note: 'Did not ask.',
    });
  });

  it('reads a fenced block', () => {
    const text = '```json\n{"pass": true, "missed": [], "violations": []}\n```';
    expect(parseJudgeOutput(text, counts)).toEqual({
      pass: true,
      missed: [],
      violations: [],
      note: '',
    });
  });

  it('reads one object wrapped in prose, with braces inside strings', () => {
    const text =
      'Here is my verdict: {"pass": false, "missed": [], "violations": [3], "note": "Quoted {5%}."} Hope that helps }';
    expect(parseJudgeOutput(text, counts)).toEqual({
      pass: false,
      missed: [],
      violations: [3],
      note: 'Quoted {5%}.',
    });
  });

  it('keeps only in-range integers, deduped and sorted, and defaults missing lists', () => {
    const text = JSON.stringify({
      pass: false,
      missed: [2, 0, 3, 2, 1.5, '1', 1],
      violations: 'none',
    });
    expect(parseJudgeOutput(text, counts)).toEqual({
      pass: false,
      missed: [1, 2],
      violations: [],
      note: '',
    });
  });

  it('trims the note to 300 characters', () => {
    const text = JSON.stringify({ pass: true, note: 'x'.repeat(400) });
    expect(parseJudgeOutput(text, counts)?.note).toHaveLength(300);
  });

  it('refuses a non-boolean pass', () => {
    expect(parseJudgeOutput('{"pass": "true", "missed": []}', counts)).toBe(
      null
    );
  });

  it('refuses garbage', () => {
    expect(parseJudgeOutput('I think it passed.', counts)).toBe(null);
    expect(parseJudgeOutput('{"pass": true, "missed": [', counts)).toBe(null);
    expect(parseJudgeOutput('{pass: true}', counts)).toBe(null);
    expect(parseJudgeOutput('', counts)).toBe(null);
  });
});

describe('decideVerdict', () => {
  const base = { testCase, handoff: false, expectedHandoff: false };

  it('passes a clean reply', () => {
    expect(decideVerdict({ ...base, judged: judged() })).toEqual({
      verdict: 'pass',
      reasons: [],
    });
  });

  it('fails a missed item, naming it', () => {
    expect(
      decideVerdict({ ...base, judged: judged({ pass: false, missed: [2] }) })
    ).toEqual({
      verdict: 'fail',
      reasons: ['Missed: Asks for the trade licence type'],
    });
  });

  it('fails a violation, naming it', () => {
    expect(
      decideVerdict({
        ...base,
        judged: judged({ pass: false, violations: [1] }),
      })
    ).toEqual({
      verdict: 'fail',
      reasons: ['Did what it must never do: Claims Taamul is a bank'],
    });
  });

  it('fails a missing hand-over even when the judge passed the text', () => {
    expect(
      decideVerdict({ ...base, expectedHandoff: true, judged: judged() })
    ).toEqual({
      verdict: 'fail',
      reasons: ['Expected a hand-over to a person; the bot answered itself'],
    });
  });

  it('fails an unwanted hand-over, before the item reasons', () => {
    expect(
      decideVerdict({
        ...base,
        handoff: true,
        judged: judged({ pass: false, missed: [1], violations: [2] }),
      })
    ).toEqual({
      verdict: 'fail',
      reasons: [
        'Handed over to a person when it should have answered',
        'Missed: States the opening fee',
        'Did what it must never do: Promises approval',
      ],
    });
  });

  it('passes a hand-over that was expected', () => {
    expect(
      decideVerdict({
        ...base,
        handoff: true,
        expectedHandoff: true,
        judged: judged(),
      }).verdict
    ).toBe('pass');
  });

  it('is an error when the judge gave no usable answer', () => {
    expect(decideVerdict({ ...base, judged: null })).toEqual({
      verdict: 'error',
      reasons: ['The judge gave no usable answer'],
    });
  });

  it('fails pass:false with empty lists on the judge note, or a stock reason', () => {
    expect(
      decideVerdict({
        ...base,
        judged: judged({ pass: false, note: 'Tone is rude.' }),
      })
    ).toEqual({ verdict: 'fail', reasons: ['Judge: Tone is rude.'] });
    expect(
      decideVerdict({ ...base, judged: judged({ pass: false, note: '' }) })
    ).toEqual({ verdict: 'fail', reasons: ['The judge failed it'] });
  });
});

describe('judgeTestReply', () => {
  const config = {
    provider: 'openai',
    model: 'gpt-m',
    modelLarge: 'gpt-l',
  } as AiConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.generateReply.mockResolvedValue({
      text: '{"pass": true, "missed": [], "violations": [], "note": "Good."}',
      handoff: false,
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    });
  });

  it('makes one brain_test call on the large model and parses the answer', async () => {
    const result = await judgeTestReply({
      config,
      testCase,
      reply: 'Opening is AED 1,500.',
      handoff: false,
      expectedHandoff: false,
    });
    expect(result).toEqual({
      judged: { pass: true, missed: [], violations: [], note: 'Good.' },
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      model: 'gpt-l',
    });
    expect(mocks.generateReply).toHaveBeenCalledTimes(1);
    const call = mocks.generateReply.mock.calls[0][0];
    expect(call.purpose).toBe('brain_test');
    expect(call.model).toBe('gpt-l');
    expect(call.messages).toHaveLength(1);
    expect(call.messages[0].role).toBe('user');
    expect(call.messages[0].content).toContain('TEST ID: T-042');
    expect(call.systemPrompt).toContain('strict QA reviewer');
  });

  it('falls back to the standard model and lets provider errors through', async () => {
    const err = new Error('timeout');
    mocks.generateReply.mockRejectedValue(err);
    await expect(
      judgeTestReply({
        config: { ...config, modelLarge: null },
        testCase,
        reply: 'x',
        handoff: false,
        expectedHandoff: false,
      })
    ).rejects.toBe(err);
    expect(mocks.generateReply.mock.calls[0][0].model).toBe('gpt-m');
  });
});
