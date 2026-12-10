import { describe, expect, it, vi } from 'vitest';
import {
  ASK_MAX_CHARS,
  askAssistant,
  AssistantRequestError,
  buildHistory,
  cleanQuestion,
  failureKey,
  HISTORY_MAX_TURNS,
  type PanelMessage,
} from './chat';

const msg = (over: Partial<PanelMessage>): PanelMessage => ({
  id: 'i',
  role: 'user',
  text: 'hi',
  ...over,
});
const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('failureKey', () => {
  it.each([
    [400, 'ai_not_configured', 'notSetUp'],
    [451, 'transfer_refused', 'privacy'],
    [401, undefined, 'signedOut'],
    [403, undefined, 'noAccess'],
    [429, undefined, 'busy'],
    [502, 'rate_limited', 'busy'],
    [500, undefined, 'unavailable'],
  ])('%s %s -> %s', (status, code, key) => {
    expect(failureKey(status, code)).toBe(key);
  });
});

describe('buildHistory', () => {
  it('keeps text turns only, skips failures, caps the count and length', () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      msg({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: `t${i}` })
    );
    many.push(msg({ id: 'f', text: 'boom', failed: 'unavailable' }));
    many.push(msg({ id: 'e', text: '   ' }));
    const h = buildHistory(many);
    expect(h).toHaveLength(HISTORY_MAX_TURNS);
    expect(h.at(-1)?.text).toBe('t13');
    expect(
      buildHistory([msg({ text: 'x'.repeat(5000) })])[0].text
    ).toHaveLength(ASK_MAX_CHARS);
  });
});

describe('cleanQuestion', () => {
  it('trims, caps and refuses blank', () => {
    expect(cleanQuestion('  hi  ')).toBe('hi');
    expect(cleanQuestion('   ')).toBeNull();
    expect(cleanQuestion('x'.repeat(3000))).toHaveLength(ASK_MAX_CHARS);
  });
});

describe('askAssistant', () => {
  it('returns the answer and the distinct tools that worked', async () => {
    const f = reply(200, {
      answer: 'Submitted',
      stoppedBy: 'answer',
      calls: [
        { tool: 'search_contacts', status: 'ok' },
        { tool: 'search_contacts', status: 'ok' },
        { tool: 'get_contact', status: 'denied' },
        { tool: 'get_case_status', status: 'ok' },
      ],
    });
    const a = await askAssistant(f, 'status?', [{ role: 'user', text: 'x' }]);
    expect(a).toEqual({
      answer: 'Submitted',
      limited: false,
      looked: ['search_contacts', 'get_case_status'],
    });
    const init = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(init[0]).toBe('/api/assist/chat');
    expect(JSON.parse(String(init[1].body))).toEqual({
      message: 'status?',
      history: [{ role: 'user', text: 'x' }],
    });
  });
  it('flags a limited answer', async () => {
    const a = await askAssistant(
      reply(200, { answer: 'Stopped', stoppedBy: 'limit', calls: [] }),
      'q',
      []
    );
    expect(a.limited).toBe(true);
  });
  it('turns failures into message keys', async () => {
    await expect(
      askAssistant(reply(400, { code: 'ai_not_configured' }), 'q', [])
    ).rejects.toMatchObject({ key: 'notSetUp' });
    await expect(askAssistant(reply(200, {}), 'q', [])).rejects.toBeInstanceOf(
      AssistantRequestError
    );
    await expect(
      askAssistant(
        vi.fn(async () => {
          throw new TypeError('offline');
        }),
        'q',
        []
      )
    ).rejects.toMatchObject({ key: 'unavailable' });
  });
});
