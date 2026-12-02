import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  rpc: vi.fn(),
  read: vi.fn(),
  port: null as unknown,
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc, storage: { from: () => ({}) } }),
}));
vi.mock('@/lib/judge/jev', () => ({ jevPort: () => m.port }));
vi.mock('@/lib/case-files/bytes', () => ({ readDocumentBytes: m.read }));

import { fakeJudge } from '@/lib/judge/fake';

import { POST } from './route';

const TRAY = '11111111-1111-4111-8111-111111111111';
const CASE_A = '22222222-2222-4222-8222-222222222222';
const CASE_B = '33333333-3333-4333-8333-333333333333';
const params = { params: Promise.resolve({ id: TRAY }) };
const post = () => POST(new Request('http://x', { method: 'POST' }), params);

const INPUT = {
  tray: {
    id: TRAY,
    caption: 'please check',
    mime: 'image/png',
    original_name: 'a.png',
    media_url: null,
  },
  candidate_banks: ['RAK', 'ENBD'],
  banks: [
    { code: 'RAK', name: 'RAKBANK' },
    { code: 'ENBD', name: 'Emirates NBD' },
  ],
  checklists: {},
  candidates: [
    {
      case_id: CASE_A,
      case_number: 'TC-26-00001-RAK',
      bank_code: 'RAK',
      missing: [],
    },
    {
      case_id: CASE_B,
      case_number: 'TC-26-00001-ENB',
      bank_code: 'ENBD',
      missing: [],
    },
  ],
};

function db(settings: Record<string, unknown>) {
  m.rpc.mockImplementation(async (fn: string) => {
    if (fn === 'desk_jev_settings_get') return { data: settings, error: null };
    if (fn === 'desk_jev_tray_input') return { data: INPUT, error: null };
    if (fn === 'desk_jev_tray_record') return { data: 3, error: null };
    return { data: null, error: { code: 'XX' } };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  m.port = null;
  m.read.mockResolvedValue(null);
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

describe('POST /api/desk/judge/tray/[id]', () => {
  it('501 NOT_CONFIGURED without Jev, touching nothing', async () => {
    const res = await post();
    expect(res.status).toBe(501);
    expect((await res.json()).code).toBe('NOT_CONFIGURED');
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('off by default: answers off and asks Jev nothing', async () => {
    const port = fakeJudge();
    m.port = port;
    db({ enabled: false });
    expect(await (await post()).json()).toEqual({ status: 'off' });
    expect(port.calls).toHaveLength(0);
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual([
      'desk_jev_settings_get',
    ]);
  });

  it('shadow: stored under the tray, nothing shown', async () => {
    const port = fakeJudge();
    m.port = port;
    db({ enabled: true, mode: 'shadow' });
    expect(await (await post()).json()).toEqual({ status: 'shadow' });
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual([
      'desk_jev_settings_get',
      'desk_jev_tray_input',
      'desk_jev_tray_record',
    ]);
    expect(m.rpc.mock.calls[2]![1]).toMatchObject({
      p_account: 'acc-1',
      p_tray: TRAY,
    });
  });

  it('live: the banded candidates, none pre-selected on a close call', async () => {
    m.port = fakeJudge((call) =>
      'j4_case' in call.questions
        ? {
            j4_case: {
              choice: 'c1',
              p: 0.5,
              runnerUp: { key: 'c2', p: 0.45 },
            },
          }
        : {}
    );
    db({ enabled: true, mode: 'live' });
    const body = await (await post()).json();
    expect(body.status).toBe('live');
    expect(body.suggestions.trayId).toBe(TRAY);
    expect(body.suggestions.kind).toBeNull();
    expect(body.suggestions.cases.suggestedCaseId).toBeNull();
    expect(body.suggestions.cases.close).toBe(true);
    expect(
      body.suggestions.cases.candidates.map((c: { caseId: string }) => c.caseId)
    ).toEqual([CASE_A, CASE_B]);
    // no probabilities reach the browser
    expect(JSON.stringify(body)).not.toContain('0.45');
  });

  it('unavailable when Jev does not answer', async () => {
    m.port = fakeJudge(() => 'TIMEOUT');
    db({ enabled: true, mode: 'live' });
    expect(await (await post()).json()).toEqual({ status: 'unavailable' });
  });

  it('404 TRAY_NOT_FOUND for someone who may not sort it', async () => {
    m.port = fakeJudge();
    m.rpc.mockImplementation(async (fn: string) =>
      fn === 'desk_jev_settings_get'
        ? { data: { enabled: true }, error: null }
        : { data: null, error: { hint: 'TRAY_NOT_FOUND', code: '23514' } }
    );
    const res = await post();
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('TRAY_NOT_FOUND');
  });

  it('400 for an id that is not a uuid', async () => {
    m.port = fakeJudge();
    const res = await POST(new Request('http://x', { method: 'POST' }), {
      params: Promise.resolve({ id: 'nope' }),
    });
    expect(res.status).toBe(400);
    expect(m.rpc).not.toHaveBeenCalled();
  });
});
