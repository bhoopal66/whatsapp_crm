import { describe, expect, it, vi } from 'vitest';
import {
  ASK_MAX_CHARS,
  askAssistant,
  AssistantRequestError,
  buildHistory,
  cleanQuestion,
  decidePending,
  failureKey,
  HISTORY_MAX_TURNS,
  parsePending,
  resumeAssistant,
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

describe('pending actions', () => {
  const ID = '33333333-3333-4333-8333-333333333333';
  const NONCE = 'abcdef0123456789abcd';
  const prompt = `Assistant action awaiting your confirmation\nTool: Add a note\nReply CONFIRM ${NONCE} to allow it once, or DENY ${NONCE}.`;

  it('reads the pending action and its one-time code from an answer', async () => {
    const a = await askAssistant(
      reply(200, {
        answer: 'needs confirmation',
        stoppedBy: 'needs_confirmation',
        calls: [],
        pending: { id: ID, prompt },
      }),
      'add a note',
      []
    );
    expect(a.pending).toEqual({ id: ID, prompt, nonce: NONCE });
    expect(a.limited).toBe(false);
  });

  it('ignores a malformed pending block rather than showing a button that cannot work', () => {
    expect(parsePending({ id: 'x', prompt })).toBeUndefined();
    expect(parsePending({ id: ID, prompt: 'no code here' })).toBeUndefined();
    expect(parsePending(null)).toBeUndefined();
  });

  it("sends the person's decision with the code, then resumes by id only", async () => {
    const decide = reply(200, { ok: true });
    await decidePending(decide, { id: ID, nonce: NONCE }, 'confirm');
    const [url, init] = decide.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(`/api/assist/pending/${ID}`);
    expect(JSON.parse(String(init.body))).toEqual({
      decision: 'confirm',
      nonce: NONCE,
    });

    const resume = reply(200, { answer: 'Done.' });
    await resumeAssistant(resume, ID);
    const [, rinit] = resume.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(rinit.body))).toEqual({
      resume: { pendingId: ID },
    });
  });

  it('maps an expired or refused confirmation to its own message', async () => {
    await expect(
      decidePending(
        reply(409, { error: 'EXPIRED' }),
        { id: ID, nonce: NONCE },
        'confirm'
      )
    ).rejects.toMatchObject({ key: 'expired' });
    await expect(
      decidePending(
        reply(409, { error: 'BAD_NONCE' }),
        { id: ID, nonce: NONCE },
        'confirm'
      )
    ).rejects.toMatchObject({ key: 'refused' });
    await expect(
      resumeAssistant(reply(409, { code: 'expired' }), ID)
    ).rejects.toMatchObject({ key: 'expired' });
    await expect(
      resumeAssistant(reply(409, { code: 'not_confirmed' }), ID)
    ).rejects.toMatchObject({ key: 'refused' });
  });
});
