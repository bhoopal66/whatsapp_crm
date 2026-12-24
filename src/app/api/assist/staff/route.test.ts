// The staff assistant's endpoint: who may use it, the workspace switch,
// the body's shape, the rate limits and the AI key, each checked in that
// order so a refused request never reaches the next step; and every
// answer, success or refusal, is no-store with our own error text.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveLocale } from '@/i18n/locales';
import { AiError } from '@/lib/ai/types';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  readStaffAssistEnabled: vi.fn(),
  checkRateLimit: vi.fn(),
  loadAiConfig: vi.fn(),
  supabaseAdmin: vi.fn(),
  runStaffAssist: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/staff-assist/settings', () => ({
  readStaffAssistEnabled: m.readStaffAssistEnabled,
}));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: m.checkRateLimit,
}));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: m.loadAiConfig }));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: m.supabaseAdmin }));
vi.mock('@/lib/staff-assist/run', () => ({
  runStaffAssist: m.runStaffAssist,
}));

import { UnauthorizedError } from '@/lib/auth/account';
import { POST } from './route';

const USER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const RLS = { tag: 'rls' };
const ADMIN = { tag: 'admin' };
const CONFIG = { provider: 'openai', model: 'gpt-x', apiKey: 'k' };
const RESULT = {
  answer: 'Case 12 is waiting on a salary certificate.',
  stoppedBy: 'answer',
  calls: [{ tool: 'get_case_status', status: 'ok' }],
  cards: [],
};
const OK_LIMIT = { success: true, limit: 20, remaining: 19, reset: 0 };
const NO_LIMIT = {
  success: false,
  limit: 20,
  remaining: 0,
  reset: Date.now() + 30_000,
};

const post = (body: unknown) =>
  POST(
    new Request('http://x/api/assist/staff', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
const ask = () => post({ message: 'Where is case 12?' });

const as = (role: string, salesRestricted = false) =>
  m.getCurrentAccount.mockResolvedValue({
    supabase: RLS,
    userId: USER,
    accountId: ACCOUNT,
    role,
    salesRestricted,
  });

async function expectFail(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  const body = await res.json();
  expect(body.code).toBe(code);
  expect(typeof body.error).toBe('string');
  expect(Object.keys(body).sort()).toEqual(['code', 'error']);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
}

beforeEach(() => {
  vi.clearAllMocks();
  as('agent');
  m.readStaffAssistEnabled.mockResolvedValue(true);
  m.checkRateLimit.mockReturnValue(OK_LIMIT);
  m.supabaseAdmin.mockReturnValue(ADMIN);
  m.loadAiConfig.mockResolvedValue(CONFIG);
  m.runStaffAssist.mockResolvedValue(RESULT);
});

describe('POST /api/assist/staff', () => {
  it('answers with the loop result, passing the trimmed message and history', async () => {
    const history = [
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: 'Hello. What do you need?' },
    ];
    const res = await post({ message: '  Where is case 12?  ', history });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual(RESULT);
    expect(m.runStaffAssist).toHaveBeenCalledTimes(1);
    expect(m.runStaffAssist).toHaveBeenCalledWith({
      config: CONFIG,
      userId: USER,
      accountId: ACCOUNT,
      rls: RLS,
      admin: ADMIN,
      message: 'Where is case 12?',
      history,
      // No language cookie: the workspace default.
      locale: resolveLocale(undefined),
    });
    expect(m.readStaffAssistEnabled).toHaveBeenCalledWith(RLS, ACCOUNT);
    expect(m.loadAiConfig).toHaveBeenCalledWith(ADMIN, ACCOUNT);
    expect(m.checkRateLimit.mock.calls.map((c) => c[0])).toEqual([
      `staff-assist:${USER}`,
      `staff-assist-acct:${ACCOUNT}`,
    ]);
  });

  it("hands the person's app language to the run, only a known one", async () => {
    const withCookie = (cookie: string) =>
      POST(
        new Request('http://x/api/assist/staff', {
          method: 'POST',
          headers: { cookie },
          body: JSON.stringify({ message: 'Hi' }),
        })
      );
    await withCookie('a=1; NEXT_LOCALE=ar; b=2');
    expect(m.runStaffAssist.mock.calls[0][0].locale).toBe('ar');
    await withCookie('NEXT_LOCALE=xx-evil');
    expect(m.runStaffAssist.mock.calls[1][0].locale).toBe(
      resolveLocale(undefined)
    );
  });

  const NOTE = { fate: 'saved', customer: 'Asha', note: 'Sends it Sunday' };
  const withNotes = (notes: unknown, role = 'assistant') => ({
    message: 'q',
    history: [{ role, text: 'a', notes }],
  });

  it('passes what became of the earlier notes, and nothing else of them', async () => {
    const notes = [
      { ...NOTE, pendingId: 'p1' },
      { ...NOTE, customer: null },
    ];
    expect((await post(withNotes(notes))).status).toBe(200);
    expect(m.runStaffAssist.mock.calls[0][0].history).toEqual([
      {
        role: 'assistant',
        text: 'a',
        notes: [NOTE, { ...NOTE, customer: null }],
      },
    ]);
  });

  it('passes an empty history when none is sent', async () => {
    await ask();
    expect(m.runStaffAssist.mock.calls[0][0].history).toEqual([]);
  });

  it('answers who-is-asking errors through toErrorResponse, no-store', async () => {
    m.getCurrentAccount.mockRejectedValue(new UnauthorizedError());
    const res = await ask();
    expect(res.status).toBe(401);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(m.readStaffAssistEnabled).not.toHaveBeenCalled();
  });

  it.each([
    ['a viewer', 'viewer', false],
    ['a bank guest', 'bank_guest', false],
    ['a restricted sales agent', 'agent', true],
  ])(
    'refuses %s before reading the switch',
    async (_label, role, restricted) => {
      as(role, restricted);
      await expectFail(await ask(), 403, 'staff_assist_role');
      expect(m.readStaffAssistEnabled).not.toHaveBeenCalled();
      expect(m.checkRateLimit).not.toHaveBeenCalled();
      expect(m.loadAiConfig).not.toHaveBeenCalled();
      expect(m.runStaffAssist).not.toHaveBeenCalled();
    }
  );

  it('refuses while the switch is off, before the body, limits, key or loop', async () => {
    m.readStaffAssistEnabled.mockResolvedValue(false);
    await expectFail(await post('not json'), 403, 'staff_assist_off');
    expect(m.checkRateLimit).not.toHaveBeenCalled();
    expect(m.supabaseAdmin).not.toHaveBeenCalled();
    expect(m.loadAiConfig).not.toHaveBeenCalled();
    expect(m.runStaffAssist).not.toHaveBeenCalled();
  });

  const long = 'x'.repeat(2001);
  it.each([
    ['not JSON', 'not json'],
    ['a missing message', { history: [] }],
    ['a message blank after trim', { message: '   \n ' }],
    ['a 2001-character message', { message: long }],
    ['a history that is not an array', { message: 'q', history: 'hi' }],
    [
      'eleven history entries',
      {
        message: 'q',
        history: Array.from({ length: 11 }, () => ({
          role: 'user',
          text: 'a',
        })),
      },
    ],
    [
      'a bad history role',
      { message: 'q', history: [{ role: 'system', text: 'a' }] },
    ],
    [
      'a 2001-character history text',
      { message: 'q', history: [{ role: 'user', text: long }] },
    ],
    ['notes that are not a list', withNotes({ 0: NOTE })],
    ['four notes on one answer', withNotes([NOTE, NOTE, NOTE, NOTE])],
    ['notes on a question', withNotes([NOTE], 'user')],
    ['an unknown fate', withNotes([{ ...NOTE, fate: 'sent' }])],
    ['a name that is no text', withNotes([{ ...NOTE, customer: 7 }])],
    [
      'a 201-character name',
      withNotes([{ ...NOTE, customer: 'x'.repeat(201) }]),
    ],
    ['a missing note text', withNotes([{ ...NOTE, note: undefined }])],
    ['a 1001-character note', withNotes([{ ...NOTE, note: 'x'.repeat(1001) }])],
  ])('refuses %s before the limits', async (_label, body) => {
    await expectFail(await post(body), 400, 'bad_request');
    expect(m.checkRateLimit).not.toHaveBeenCalled();
    expect(m.runStaffAssist).not.toHaveBeenCalled();
  });

  it('accepts a 2000-character message and ten history entries', async () => {
    const res = await post({
      message: 'x'.repeat(2000),
      history: Array.from({ length: 10 }, () => ({
        role: 'assistant',
        text: 'y'.repeat(2000),
      })),
    });
    expect(res.status).toBe(200);
  });

  it('refuses over the per-user limit before the account limit', async () => {
    m.checkRateLimit.mockReturnValueOnce(NO_LIMIT);
    const res = await ask();
    await expectFail(res, 429, 'rate_limited');
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(m.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(m.loadAiConfig).not.toHaveBeenCalled();
    expect(m.runStaffAssist).not.toHaveBeenCalled();
  });

  it('refuses over the per-account limit before the key', async () => {
    m.checkRateLimit
      .mockReturnValueOnce(OK_LIMIT)
      .mockReturnValueOnce(NO_LIMIT);
    await expectFail(await ask(), 429, 'rate_limited');
    expect(m.checkRateLimit.mock.calls[1][0]).toBe(
      `staff-assist-acct:${ACCOUNT}`
    );
    expect(m.loadAiConfig).not.toHaveBeenCalled();
    expect(m.runStaffAssist).not.toHaveBeenCalled();
  });

  it('answers ai_not_configured with no AI key, as the case Assistant does', async () => {
    m.loadAiConfig.mockResolvedValue(null);
    await expectFail(await ask(), 400, 'ai_not_configured');
    expect(m.runStaffAssist).not.toHaveBeenCalled();
  });

  it('answers key_decrypt_failed when the key cannot be read', async () => {
    m.loadAiConfig.mockRejectedValue(new Error('bad decrypt: iv mismatch'));
    const res = await ask();
    await expectFail(res, 400, 'key_decrypt_failed');
    expect(m.runStaffAssist).not.toHaveBeenCalled();
  });

  it('answers ai_spend_cap 429 when the loop stops at the spend cap', async () => {
    m.runStaffAssist.mockRejectedValue(
      new AiError('Monthly AI budget reached', {
        code: 'ai_spend_cap',
        status: 429,
      })
    );
    await expectFail(await ask(), 429, 'ai_spend_cap');
  });

  it.each([
    [
      'a provider error',
      new AiError('provider says: org-SECRET quota', {
        code: 'provider_error',
        status: 400,
      }),
    ],
    [
      'an unexpected error',
      new Error('relation "secret_table" does not exist'),
    ],
  ])('answers ai_failed 502 for %s, without its words', async (_l, err) => {
    m.runStaffAssist.mockRejectedValue(err);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await ask();
    const text = await res.clone().text();
    await expectFail(res, 502, 'ai_failed');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('secret_table');
    spy.mockRestore();
  });
});
