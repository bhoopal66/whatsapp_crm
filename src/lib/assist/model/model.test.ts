import { describe, expect, it } from 'vitest';
import { anthropicBody, parseAnthropicStep } from './anthropic';
import { openAiBody, parseOpenAiStep } from './openai';
import type { StepRequest, Turn } from './types';

const turns: Turn[] = [
  { role: 'user', text: 'status?' },
  {
    role: 'assistant',
    text: 'Checking.',
    calls: [{ id: 'c1', name: 'get_contact', args: { contactId: 'x' } }],
  },
  {
    role: 'tool',
    results: [
      { callId: 'c1', name: 'get_contact', content: '{"a":1}', isError: false },
    ],
  },
];
const req = (tools = true): StepRequest => ({
  system: 'SYS',
  turns,
  maxTokens: 100,
  timeoutMs: 1000,
  tools: tools
    ? [
        {
          name: 'get_contact',
          description: 'd',
          inputSchema: { type: 'object' },
        },
      ]
    : [],
});

describe('anthropic shapes', () => {
  it('sends tool_use and tool_result blocks', () => {
    const b = anthropicBody('m', req()) as {
      messages: { role: string; content: unknown }[];
      tools: unknown[];
      system: string;
    };
    expect(b.system).toBe('SYS');
    expect(b.tools).toHaveLength(1);
    expect(b.messages[1].content).toEqual([
      { type: 'text', text: 'Checking.' },
      {
        type: 'tool_use',
        id: 'c1',
        name: 'get_contact',
        input: { contactId: 'x' },
      },
    ]);
    expect(b.messages[2]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'c1',
          content: '{"a":1}',
          is_error: false,
        },
      ],
    });
  });
  it('omits tools when there are none', () => {
    expect('tools' in (anthropicBody('m', req(false)) as object)).toBe(false);
  });
  it('parses text, tool calls and usage', () => {
    const s = parseAnthropicStep({
      content: [
        { type: 'text', text: 'Hi ' },
        {
          type: 'tool_use',
          id: 't1',
          name: 'search_contacts',
          input: { query: 'a' },
        },
      ],
      usage: { input_tokens: 5, output_tokens: 7 },
    });
    expect(s.text).toBe('Hi');
    expect(s.calls).toEqual([
      { id: 't1', name: 'search_contacts', args: { query: 'a' } },
    ]);
    expect(s.usage).toEqual({
      promptTokens: 5,
      completionTokens: 7,
      totalTokens: 12,
    });
  });
  it('rejects an empty response', () => {
    expect(() => parseAnthropicStep({ content: [] })).toThrow('empty');
  });
});

describe('openai shapes', () => {
  it('sends tool_calls and one tool message per result', () => {
    const b = openAiBody('m', req()) as {
      messages: Record<string, unknown>[];
      tools: unknown[];
    };
    expect(b.messages[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(b.messages[2]).toMatchObject({
      role: 'assistant',
      tool_calls: [
        {
          id: 'c1',
          type: 'function',
          function: { name: 'get_contact', arguments: '{"contactId":"x"}' },
        },
      ],
    });
    expect(b.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: '{"a":1}',
    });
    expect(b.tools).toHaveLength(1);
  });
  it('omits tools when there are none', () => {
    expect('tools' in (openAiBody('m', req(false)) as object)).toBe(false);
  });
  it('parses calls, and marks unparseable arguments for the tool to refuse', () => {
    const s = parseOpenAiStep({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: 'a',
                function: {
                  name: 'get_contact',
                  arguments: '{"contactId":"x"}',
                },
              },
              {
                id: 'b',
                function: { name: 'get_contact', arguments: '{oops' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
    expect(s.calls[0].args).toEqual({ contactId: 'x' });
    expect(s.calls[1].args).toBe('__unparseable__');
    expect(s.usage?.totalTokens).toBe(5);
  });
});
