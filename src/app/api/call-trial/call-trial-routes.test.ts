// The trial's routes (migration 448): owners and admins only, the key goes
// in and never comes out, and a call's words are read only after the
// access log took the read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import {
  createFakeDb,
  type FakeDb,
  type Row,
} from '@/lib/pbx/__tests__/fake-db';
import { decrypt } from '@/lib/whatsapp/encryption';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  runTrialStep: vi.fn(),
  service: null as unknown,
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn((err: Error) =>
    Response.json(
      { error: err.message },
      { status: err.message === 'Insufficient role' ? 403 : 500 }
    )
  ),
}));
vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => mocks.service,
}));
vi.mock('@/lib/call-trial/run', () => ({ runTrialStep: mocks.runTrialStep }));

import { PATCH, POST as OPEN } from './calls/[id]/route';
import { DELETE, PUT } from './key/route';
import { GET, POST } from './route';
import { POST as STEP } from './step/route';

const A = '00000000-0000-4000-8000-00000000000a';
const U1 = '00000000-0000-4000-8000-0000000000c1';
const U2 = '00000000-0000-4000-8000-0000000000c2';
const CALL = '00000000-0000-4000-8000-000000000001';
const KEY = 'tgp_v1_not_a_real_key_0000';

let rls: FakeDb;
let service: FakeDb;
let user = 0;

const call = (over: Row = {}): Row => ({
  id: CALL,
  account_id: A,
  recording_state: 'fetched',
  started_at: '2026-12-16T08:00:00.000Z',
  ...over,
});
const trialRow = (over: Row = {}): Row => ({
  call_id: CALL,
  account_id: A,
  user_id: U1,
  status: 'done',
  audio_seconds: 90,
  lines: [{ s: 1, a: 0, b: 2, t: 'Hello, words of the call.' }],
  insights: { sentiment: { overall: 'positive', summary: 'Friendly.' } },
  coaching: { score: 7, strengths: [], improvements: [] },
  agent_speaker: 1,
  words_erased_at: null,
  verdict: null,
  ...over,
});

function as(role: AccountRole) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return { accountId: A, userId: `admin-${user}`, role, supabase: rls.db };
  });
}

const req = (body?: unknown, method = 'POST') =>
  new Request('https://crm.example.com/api/call-trial', {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
const at = (id = CALL) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  // Each test its own person: the rate limits are kept per person.
  user += 1;
  rls = createFakeDb({ calls: [call()] });
  service = createFakeDb(
    {
      call_trial_calls: [trialRow()],
      call_trial_settings: [],
      call_access_log: [],
      call_recordings: [{ call_id: CALL, account_id: A, erased_at: null }],
      profiles: [],
    },
    {
      call_trial_volume: () => ({ data: [], error: null }),
      call_trial_candidates: () => ({
        data: [{ call_id: 'c9', user_id: U1, talk_seconds: 90 }],
        error: null,
      }),
      call_trial_queue: (a) => {
        if (Number(a.p_most) < 2) return { data: -1, error: null };
        service.tables.call_trial_calls.push({
          ...service.tables.call_trial_calls[0],
          call_id: 'c9',
          added_by: a.p_added_by,
        });
        return { data: 1, error: null };
      },
    }
  );
  mocks.service = service.db;
  as('admin');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('who may use it', () => {
  it.each(['team_leader', 'agent', 'viewer', 'bank_guest'] as const)(
    'refuses a %s everywhere, before any read',
    async (role) => {
      as(role);
      const answers = await Promise.all([
        GET(),
        POST(req({ action: 'preview', users: [U1], each: 10 })),
        PUT(req({ key: KEY }, 'PUT')),
        DELETE(),
        STEP(req({})),
        OPEN(req(), at()),
        PATCH(req({ verdict: 'good' }, 'PATCH'), at()),
      ]);
      expect(answers.map((r) => r.status)).toEqual(Array(7).fill(403));
      expect(service.log).toEqual([]);
      expect(rls.log).toEqual([]);
      expect(mocks.runTrialStep).not.toHaveBeenCalled();
    }
  );
});

describe('GET /api/call-trial', () => {
  it('answers figures without words', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain('words of the call');
    expect(JSON.parse(text)).toMatchObject({
      key: { saved: false },
      rows: [{ callId: CALL }],
    });
  });

  it('says when migration 448 is missing', async () => {
    service.fail('call_trial_settings', 'select', {
      message: 'x',
      code: 'PGRST205',
    });
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'not_migrated' });
  });
});

describe('POST /api/call-trial', () => {
  it.each([
    [{}],
    [{ action: 'other' }],
    [{ action: 'start', each: 10 }],
    [{ action: 'start', users: [], each: 10 }],
    [{ action: 'start', users: [U1, U2, CALL], each: 10 }],
    [{ action: 'start', users: ['not-an-id'], each: 10 }],
    [{ action: 'start', users: [U1], each: 1000 }],
    [{ action: 'start', users: [U1], each: '10' }],
  ])('answers 400 to %j', async (body) => {
    expect((await POST(req(body))).status).toBe(400);
    expect(service.tables.call_trial_calls).toHaveLength(1);
  });

  it('previews without adding, and starts without sending', async () => {
    const net = vi.fn();
    vi.stubGlobal('fetch', net);
    const pick = { users: [U1, U1], each: 10 };
    const preview = await POST(req({ action: 'preview', ...pick }));
    expect(await preview.json()).toEqual({
      calls: 1,
      seconds: 90,
      perPerson: [{ id: U1, calls: 1, seconds: 90 }],
    });
    expect(service.tables.call_trial_calls).toHaveLength(1);
    const start = await POST(req({ action: 'start', ...pick }));
    expect(await start.json()).toMatchObject({ added: 1 });
    expect(service.tables.call_trial_calls).toHaveLength(2);
    expect(net).not.toHaveBeenCalled();
  });
});

describe('/api/call-trial/key', () => {
  const together = (res: Response | Error) => {
    const net = vi.fn(async () => {
      if (res instanceof Error) throw res;
      return res;
    });
    vi.stubGlobal('fetch', net);
    return net;
  };

  it('saves a key Together takes, encrypted, and does not send it back', async () => {
    const net = together(Response.json([]));
    const res = await PUT(req({ key: ` ${KEY}\n` }, 'PUT'));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text).key.saved).toBe(true);
    expect(text).not.toContain(KEY);
    expect(net).toHaveBeenCalledTimes(1);
    const saved = String(
      service.tables.call_trial_settings[0].api_key_encrypted
    );
    expect(saved).not.toContain(KEY);
    expect(decrypt(saved)).toBe(KEY);
  });

  it.each([
    [Response.json({}, { status: 401 }), 422, 'key_refused'],
    [Response.json({}, { status: 503 }), 502, 'unavailable'],
    [new TypeError('fetch failed'), 502, 'unreachable'],
  ])(
    'does not save one it refuses or cannot check',
    async (r, status, code) => {
      together(r);
      const res = await PUT(req({ key: KEY }, 'PUT'));
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ code });
      expect(service.tables.call_trial_settings).toEqual([]);
    }
  );

  it('asks Together nothing about what cannot be a key', async () => {
    const net = together(Response.json([]));
    for (const key of [undefined, 7, '', 'short', 'two words in the key text'])
      expect((await PUT(req({ key }, 'PUT'))).status).toBe(400);
    expect(net).not.toHaveBeenCalled();
  });

  it('removes it', async () => {
    together(Response.json([]));
    await PUT(req({ key: KEY }, 'PUT'));
    expect(await (await DELETE()).json()).toEqual({
      key: { saved: false, savedAt: null },
    });
    expect(service.tables.call_trial_settings[0].api_key_encrypted).toBeNull();
  });
});

describe('POST /api/call-trial/step', () => {
  it("runs one step of the active workspace, in the page's language", async () => {
    mocks.runTrialStep.mockResolvedValue({ did: 'nothing', left: 0 });
    const res = await STEP(req({ locale: 'ar' }));
    expect(await res.json()).toEqual({ did: 'nothing', left: 0 });
    expect(mocks.runTrialStep.mock.calls[0][0]).toMatchObject({
      accountId: A,
      locale: 'ar',
    });
    await STEP(req({ locale: 'xx' }));
    expect(mocks.runTrialStep.mock.calls[1][0]).toMatchObject({ locale: 'en' });
  });
});

describe('/api/call-trial/calls/{id}', () => {
  it('logs the read, then answers the words', async () => {
    const res = await OPEN(req(), at());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      lines: [{ s: 1, t: 'Hello, words of the call.' }],
      teamSpeaker: 1,
      insights: { sentiment: { overall: 'positive' } },
      coaching: { score: 7 },
    });
    expect(service.tables.call_access_log).toMatchObject([
      { call_id: CALL, account_id: A, action: 'transcript' },
    ]);
    const order = service.log.map((l) => `${l.op} ${l.table}`);
    expect(order.indexOf('insert call_access_log')).toBeLessThan(
      order.lastIndexOf('select call_trial_calls')
    );
    // What was read before the log holds no words.
    expect(service.log.find((l) => l.table === 'call_trial_calls')!.cols).toBe(
      'call_id'
    );
  });

  it('answers 404 for a call the caller cannot see, also by a bad id', async () => {
    rls.tables.calls = [];
    expect((await OPEN(req(), at())).status).toBe(404);
    rls.tables.calls = [call({ account_id: 'another' })];
    expect((await OPEN(req(), at())).status).toBe(404);
    expect((await OPEN(req(), at('1 or 1=1'))).status).toBe(404);
    expect(service.log).toEqual([]);
  });

  it('logs nothing for a call without a text', async () => {
    service.tables.call_trial_calls = [trialRow({ lines: null })];
    const res = await OPEN(req(), at());
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'none' });
    expect(service.tables.call_access_log).toEqual([]);
  });

  it('answers no words when the log refuses the read', async () => {
    service.fail('call_access_log', 'insert', { message: 'x', code: '55000' });
    const res = await OPEN(req(), at());
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain('words of the call');
  });

  it('answers no words when the log cannot be written', async () => {
    service.fail('call_access_log', 'insert', { message: 'x', code: '57014' });
    const res = await OPEN(req(), at());
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('words of the call');
  });

  it('keeps a verdict, takes it back, and refuses anything else', async () => {
    const say = (verdict: unknown) => PATCH(req({ verdict }, 'PATCH'), at());
    expect((await say('good')).status).toBe(200);
    expect(service.tables.call_trial_calls[0].verdict).toBe('good');
    expect((await say(null)).status).toBe(200);
    expect(service.tables.call_trial_calls[0].verdict).toBeNull();
    for (const bad of ['great', undefined, 1])
      expect((await say(bad)).status).toBe(400);
    service.tables.call_trial_calls = [];
    expect((await say('good')).status).toBe(404);
  });
});
