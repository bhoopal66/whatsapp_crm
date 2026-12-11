import { describe, expect, it, vi } from 'vitest';

import {
  askStaffAssistant,
  buildHistory,
  buildRequestBody,
  cleanQuestion,
  failureFromCode,
  failureMessageKey,
  HISTORY_MAX_TURNS,
  loadStaffAssistSettings,
  MESSAGE_MAX_CHARS,
  parseAnswer,
  saveStaffAssistEnabled,
  staffAssistGate,
  STAFF_ASSIST_ERROR_CODES,
  STAFF_ASSIST_PATH,
  toolLabelKey,
  type FetchLike,
  type StaffAssistExchange,
} from './client';

const reply = (status: number, body: unknown) =>
  vi.fn<FetchLike>(async () => new Response(JSON.stringify(body), { status }));

const answered = (n: number): StaffAssistExchange[] =>
  Array.from({ length: n }, (_, i) => ({
    question: `q${i}`,
    answer: `a${i}`,
  }));

describe('cleanQuestion', () => {
  it('trims, caps and refuses blank', () => {
    expect(cleanQuestion('  hi  ')).toBe('hi');
    expect(cleanQuestion('   ')).toBeNull();
    expect(cleanQuestion('x'.repeat(3000))).toHaveLength(MESSAGE_MAX_CHARS);
  });
});

describe('buildHistory', () => {
  it('sends the last ten turns of answered exchanges, oldest first', () => {
    const h = buildHistory(answered(7));
    expect(h).toHaveLength(HISTORY_MAX_TURNS);
    expect(h[0]).toEqual({ role: 'user', text: 'q2' });
    expect(h.at(-1)).toEqual({ role: 'assistant', text: 'a6' });
  });

  it('leaves out a pending or failed question and blank text', () => {
    const h = buildHistory([
      { question: 'q0', answer: 'a0' },
      { question: 'failed' },
      { question: 'q1', answer: '   ' },
      { question: 'q2', answer: 'a2' },
    ]);
    expect(h.map((t) => t.text)).toEqual(['q0', 'a0', 'q2', 'a2']);
  });

  it('clips each text to the route limit', () => {
    const [q, a] = buildHistory([
      { question: 'x'.repeat(5000), answer: 'y'.repeat(2001) },
    ]);
    expect(q.text).toHaveLength(MESSAGE_MAX_CHARS);
    expect(a.text).toHaveLength(MESSAGE_MAX_CHARS);
  });
});

describe('buildRequestBody', () => {
  it('trims the message and refuses a blank one', () => {
    expect(buildRequestBody('  hi ', [])).toEqual({
      message: 'hi',
      history: [],
    });
    expect(buildRequestBody('  ', answered(1))).toBeNull();
  });
});

describe('failure codes', () => {
  it('maps every contract code to its own message key', () => {
    for (const code of STAFF_ASSIST_ERROR_CODES) {
      expect(failureFromCode(code)).toBe(code);
      expect(failureMessageKey(code)).toBe(`errors.${code}`);
    }
  });

  it('maps an unknown or missing code to the generic message', () => {
    expect(failureFromCode('something_new')).toBe('generic');
    expect(failureFromCode(undefined)).toBe('generic');
    expect(failureFromCode(42)).toBe('generic');
    expect(failureMessageKey('generic')).toBe('errors.generic');
  });
});

describe('toolLabelKey', () => {
  it('labels a known tool and hides any other name', () => {
    expect(toolLabelKey('get_case_status')).toBe('tools.get_case_status');
    expect(toolLabelKey('drop_tables')).toBeNull();
    expect(toolLabelKey('')).toBeNull();
  });
});

describe('parseAnswer', () => {
  const good = {
    answer: 'Submitted',
    stoppedBy: 'answer',
    calls: [
      { tool: 'search_contacts', status: 'ok' },
      { tool: 'search_contacts', status: 'error' },
      { tool: 'get_contact', status: 'denied' },
      { tool: 'internal_thing', status: 'ok' },
      { tool: 'get_case_status', status: 'ok' },
    ],
  };

  it('reads the answer, one chip per known tool, unknown tools hidden', () => {
    expect(parseAnswer(good)).toEqual({
      ok: true,
      answer: 'Submitted',
      limited: false,
      looked: [
        { tool: 'search_contacts', ok: true },
        { tool: 'get_contact', ok: false },
        { tool: 'get_case_status', ok: true },
      ],
    });
  });

  it.each(['limit', 'step_cap'])('flags stoppedBy %s as limited', (s) => {
    const r = parseAnswer({ answer: 'x', stoppedBy: s, calls: [] });
    expect(r).toMatchObject({ ok: true, limited: true });
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['no answer', { stoppedBy: 'answer', calls: [] }],
    ['a blank answer', { answer: '  ', stoppedBy: 'answer', calls: [] }],
    ['a number answer', { answer: 1, stoppedBy: 'answer', calls: [] }],
    ['an unknown stoppedBy', { answer: 'x', stoppedBy: 'done', calls: [] }],
    ['no calls', { answer: 'x', stoppedBy: 'answer' }],
    [
      'a call without a tool',
      { answer: 'x', stoppedBy: 'answer', calls: [{ status: 'ok' }] },
    ],
    [
      'a call with an unknown status',
      {
        answer: 'x',
        stoppedBy: 'answer',
        calls: [{ tool: 'get_contact', status: 'maybe' }],
      },
    ],
  ])('fails closed on a malformed body (%s) as ai_failed', (_, body) => {
    expect(parseAnswer(body)).toEqual({ ok: false, failure: 'ai_failed' });
  });
});

describe('askStaffAssistant', () => {
  it('POSTs the trimmed question with the clipped history', async () => {
    const f = reply(200, {
      answer: 'Submitted',
      stoppedBy: 'answer',
      calls: [{ tool: 'get_case_status', status: 'ok' }],
    });
    const r = await askStaffAssistant(f, '  status? ', answered(6));
    expect(r).toEqual({
      ok: true,
      answer: 'Submitted',
      limited: false,
      looked: [{ tool: 'get_case_status', ok: true }],
    });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe(STAFF_ASSIST_PATH);
    expect(init?.method).toBe('POST');
    const sent = JSON.parse(String(init?.body));
    expect(sent.message).toBe('status?');
    expect(sent.history).toHaveLength(HISTORY_MAX_TURNS);
    expect(sent.history[0]).toEqual({ role: 'user', text: 'q1' });
  });

  it('does not call the route for a blank question', async () => {
    const f = reply(200, {});
    expect(await askStaffAssistant(f, '  ', [])).toEqual({
      ok: false,
      failure: 'bad_request',
    });
    expect(f).not.toHaveBeenCalled();
  });

  it('maps an error code, never the server text', async () => {
    const r = await askStaffAssistant(
      reply(403, { error: 'internal wording', code: 'staff_assist_off' }),
      'q',
      []
    );
    expect(r).toEqual({ ok: false, failure: 'staff_assist_off' });
  });

  it('maps an unknown code or a missing body to generic', async () => {
    expect(
      await askStaffAssistant(reply(500, { code: 'boom' }), 'q', [])
    ).toEqual({ ok: false, failure: 'generic' });
    const noBody = vi.fn(async () => new Response('<html>', { status: 502 }));
    expect(await askStaffAssistant(noBody, 'q', [])).toEqual({
      ok: false,
      failure: 'generic',
    });
  });

  it('treats a malformed 200 as ai_failed', async () => {
    expect(
      await askStaffAssistant(reply(200, { answer: 'x' }), 'q', [])
    ).toEqual({ ok: false, failure: 'ai_failed' });
    const notJson = vi.fn(async () => new Response('oops', { status: 200 }));
    expect(await askStaffAssistant(notJson, 'q', [])).toEqual({
      ok: false,
      failure: 'ai_failed',
    });
  });

  it('maps a network failure to generic', async () => {
    const offline = vi.fn(async () => {
      throw new TypeError('offline');
    });
    expect(await askStaffAssistant(offline, 'q', [])).toEqual({
      ok: false,
      failure: 'generic',
    });
  });
});

describe('settings', () => {
  it('reads a well-formed GET and refuses anything else', async () => {
    const s = { enabled: false, canUse: true, canToggle: true };
    expect(await loadStaffAssistSettings(reply(200, s))).toEqual(s);
    expect(
      await loadStaffAssistSettings(reply(200, { enabled: 'yes' }))
    ).toBeNull();
    expect(await loadStaffAssistSettings(reply(403, s))).toBeNull();
    expect(
      await loadStaffAssistSettings(
        vi.fn(async () => {
          throw new TypeError('offline');
        })
      )
    ).toBeNull();
  });

  it('PUTs the switch and returns the stored value, or null', async () => {
    const f = reply(200, { enabled: true });
    expect(await saveStaffAssistEnabled(f, true)).toBe(true);
    const [, init] = f.mock.calls[0];
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ enabled: true });
    expect(
      await saveStaffAssistEnabled(reply(403, { error: 'no' }), true)
    ).toBeNull();
    expect(await saveStaffAssistEnabled(reply(200, {}), true)).toBeNull();
  });
});

describe('staffAssistGate', () => {
  const s = (enabled: boolean, canUse: boolean, canToggle: boolean) => ({
    enabled,
    canUse,
    canToggle,
  });
  it.each([
    ['loading', 'loading'],
    ['failed', 'failed'],
    [s(false, true, true), 'off_toggle'],
    [s(false, true, false), 'off'],
    [s(false, false, false), 'off'],
    [s(true, false, false), 'not_for_role'],
    [s(true, true, false), 'ready'],
    [s(true, true, true), 'ready'],
  ] as const)('%j -> %s', (state, gate) => {
    expect(staffAssistGate(state)).toBe(gate);
  });
});
