import { describe, expect, it, vi } from 'vitest';

import { caseAssistErrorKey, requestCaseText } from './client';

const CASE = '44444444-4444-4444-8444-444444444444';

describe('caseAssistErrorKey', () => {
  it('maps the route refusals to messages', () => {
    expect(caseAssistErrorKey(403, 'chat_assist_off')).toBe('off');
    expect(caseAssistErrorKey(400, 'ai_not_configured')).toBe('noAi');
    expect(caseAssistErrorKey(404, undefined)).toBe('notFound');
    expect(caseAssistErrorKey(429, undefined)).toBe('busy');
    expect(caseAssistErrorKey(451, 'transfer_basis_required')).toBe('failed');
    expect(caseAssistErrorKey(500, undefined)).toBe('failed');
  });
});

describe('requestCaseText', () => {
  it('posts the brief task with the locale and returns its text', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ text: '  1. Where it stands  ' })
    );
    const out = await requestCaseText(
      CASE,
      { task: 'brief' },
      'ar',
      fetcher as typeof fetch
    );
    expect(out).toEqual({ ok: true, text: '1. Where it stands' });
    const [url, init] = (
      fetcher.mock.calls as unknown as [string, RequestInit][]
    )[0];
    expect(url).toBe(`/api/assist/case/${CASE}`);
    expect(JSON.parse(String(init.body))).toEqual({
      task: 'brief',
      locale: 'ar',
    });
  });

  it('turns a refusal, an empty answer or a network error into a key', async () => {
    const off = vi.fn(async () =>
      Response.json({ code: 'chat_assist_off' }, { status: 403 })
    );
    expect(
      await requestCaseText(CASE, { task: 'brief' }, 'en', off as typeof fetch)
    ).toEqual({ ok: false, error: 'off' });
    const empty = vi.fn(async () => Response.json({ text: '  ' }));
    expect(
      await requestCaseText(
        CASE,
        { task: 'brief' },
        'en',
        empty as typeof fetch
      )
    ).toEqual({ ok: false, error: 'failed' });
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(
      await requestCaseText(CASE, { task: 'brief' }, 'en', down as typeof fetch)
    ).toEqual({ ok: false, error: 'failed' });
  });
});
