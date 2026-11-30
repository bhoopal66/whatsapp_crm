import { describe, expect, it } from 'vitest';

import {
  COPILOT_MESSAGE_MAX,
  copilotMessage,
  emptyCopilotView,
  foldCopilotLine,
  splitNdjson,
  type CopilotView,
} from './stream';

const at = '2026-11-29T10:00:00.000Z';
const fold = (lines: unknown[]) =>
  lines.reduce<CopilotView>(foldCopilotLine, emptyCopilotView());

describe('foldCopilotLine', () => {
  it('folds a turn: question, tool, streamed reply, settle', () => {
    const v = fold([
      { at, facts: [{ type: 'session.started', data: {} }] },
      {
        at,
        facts: [
          {
            type: 'delivery.consumed',
            data: {
              deliveryId: 'd1',
              turnId: 't1',
              parts: [{ kind: 'text', text: 'How many open chats?' }],
            },
          },
          { type: 'turn.started', data: { turnId: 't1' } },
        ],
      },
      {
        at,
        facts: [
          {
            type: 'call.requested',
            data: {
              callId: 'c1',
              capability: { kind: 'tool', name: 'taamul__listConversations' },
            },
          },
        ],
      },
      {
        progress: {
          type: 'content.delta',
          data: { partId: 'r', kind: 'reasoning', delta: 'hmm' },
        },
      },
      {
        progress: {
          type: 'content.delta',
          data: { partId: 'p1', kind: 'text', delta: 'There are ' },
        },
      },
      {
        progress: {
          type: 'content.delta',
          data: { partId: 'p1', delta: '12.' },
        },
      },
      { $eve: 'heartbeat' },
    ]);
    expect(v.nextIndex).toBe(6);
    expect(v.messages).toEqual([
      { id: 'd1', role: 'user', text: 'How many open chats?' },
    ]);
    expect(v.live).toEqual({ p1: 'There are 12.' });
    expect(v.working).toBe(true);
    expect(v.activity).toBe('taamul__listConversations');

    const done = [
      {
        at,
        facts: [
          {
            type: 'content.completed',
            data: {
              partId: 'p1',
              kind: 'text',
              phase: 'reply',
              value: 'There are 12.',
            },
          },
          {
            type: 'turn.settled',
            data: { turnId: 't1', outcome: 'completed' },
          },
        ],
      },
    ].reduce(foldCopilotLine, v);
    expect(done.messages.at(-1)).toEqual({
      id: 'p1',
      role: 'assistant',
      text: 'There are 12.',
    });
    expect(done.live).toEqual({});
    expect(done.working).toBe(false);
    expect(done.activity).toBeNull();
    expect(done.nextIndex).toBe(7);
  });

  it('keeps reasoning and control calls out, and replays idempotently', () => {
    const line = {
      at,
      facts: [
        {
          type: 'content.completed',
          data: {
            partId: 'x',
            kind: 'reasoning',
            phase: 'reply',
            value: 'secret',
          },
        },
        {
          type: 'call.requested',
          data: { capability: { kind: 'control', name: 'reply' } },
        },
        {
          type: 'content.completed',
          data: {
            partId: 'n',
            kind: 'text',
            phase: 'narration',
            value: 'Looking…',
          },
        },
      ],
    };
    const v = fold([line, line]);
    expect(v.messages).toEqual([
      { id: 'n', role: 'assistant', text: 'Looking…', narration: true },
    ]);
    expect(v.activity).toBeNull();
  });

  it('records failures, the end, and transport signals', () => {
    const v = fold([
      {
        at,
        facts: [
          {
            type: 'turn.settled',
            data: {
              outcome: 'failed',
              error: { code: 'MODEL_ERROR', message: 'x' },
            },
          },
        ],
      },
      { $eve: 'stream.lease-ended' },
    ]);
    expect(v.error).toBe('MODEL_ERROR');
    expect(v.transport).toBe('lease-ended');
    const e = fold([
      {
        at,
        facts: [{ type: 'session.ended', data: { outcome: 'completed' } }],
      },
      { $eve: 'stream.ended' },
    ]);
    expect(e.ended).toBe(true);
    expect(e.transport).toBe('ended');
    expect(foldCopilotLine(e, 'junk')).toBe(e);
  });
});

describe('splitNdjson', () => {
  it('keeps the unfinished tail and skips bad lines', () => {
    const { lines, rest } = splitNdjson('{"a":1}\n\nnot json\n{"b":');
    expect(lines).toEqual([{ a: 1 }]);
    expect(rest).toBe('{"b":');
  });
});

describe('copilotMessage', () => {
  it('trims and caps', () => {
    expect(copilotMessage('  hi ')).toBe('hi');
    expect(copilotMessage('   ')).toBeNull();
    expect(copilotMessage(5)).toBeNull();
    expect(copilotMessage('x'.repeat(COPILOT_MESSAGE_MAX + 1))).toBeNull();
  });
});
