// The case Assistant's routes refuse while the workspace switch is off
// (343), for every role, before reading the case, the AI key or calling a
// model; refuse a department kept out of the sales areas; and the run
// route refuses arguments that name a final stage or another case before
// anything is built.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  loadAiConfig: vi.fn(),
  generateReply: vi.fn(),
  supabaseAdmin: vi.fn(),
  enabled: null as unknown,
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: m.loadAiConfig }));
vi.mock('@/lib/ai/generate', () => ({ generateReply: m.generateReply }));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: m.supabaseAdmin }));

import { POST } from './route';
import { POST as RUN } from './run/route';
import { POST as REVISE } from './revise/route';

const USER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CASE = '44444444-4444-4444-8444-444444444444';
const OTHER = '55555555-5555-4555-8555-555555555555';
const PENDING = '33333333-3333-4333-8333-333333333333';

function rls() {
  const b = {
    select: () => b,
    eq: () => b,
    maybeSingle: async () => ({ data: m.enabled, error: null }),
  };
  return { from: () => b, rpc: vi.fn() };
}

const brief = () =>
  POST(
    new Request(`http://x/api/assist/case/${CASE}`, {
      method: 'POST',
      body: JSON.stringify({ task: 'brief' }),
    }),
    { params: Promise.resolve({ caseId: CASE }) }
  );
const run = (args: unknown, tool = 'case_move_stage') =>
  RUN(
    new Request(`http://x/api/assist/case/${CASE}/run`, {
      method: 'POST',
      body: JSON.stringify({ pendingId: PENDING, tool, args }),
    }),
    { params: Promise.resolve({ caseId: CASE }) }
  );
const move = { caseId: CASE, from: 'Interested', to: 'Submitted' };
const revise = (body: unknown) =>
  REVISE(
    new Request(`http://x/api/assist/case/${CASE}/revise`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ caseId: CASE }) }
  );
const editedNote = {
  pendingId: PENDING,
  nonce: 'abcdef0123456789abcd',
  tool: 'case_add_note',
  args: { caseId: CASE, body: 'edited' },
};

beforeEach(() => {
  vi.clearAllMocks();
  m.enabled = null;
});

const as = (role: string, salesRestricted = false) =>
  m.getCurrentAccount.mockResolvedValue({
    supabase: rls(),
    userId: USER,
    accountId: ACCOUNT,
    role,
    salesRestricted,
  });

describe('the case assistant routes', () => {
  it.each(['owner', 'admin', 'team_leader', 'agent'])(
    'refuse a %s while the switch is off',
    async (role) => {
      as(role);
      for (const res of [await brief(), await run(move)]) {
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe('chat_assist_off');
      }
      expect(m.supabaseAdmin).not.toHaveBeenCalled();
      expect(m.loadAiConfig).not.toHaveBeenCalled();
      expect(m.generateReply).not.toHaveBeenCalled();
    }
  );

  it('refuse a viewer and a department kept out of sales', async () => {
    m.enabled = { enabled: true };
    as('viewer');
    expect((await brief()).status).toBe(403);
    as('agent', true);
    expect((await brief()).status).toBe(403);
    expect((await run(move)).status).toBe(403);
    expect(m.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('run refuses a final stage, another case, or a send before building anything', async () => {
    m.enabled = { enabled: true };
    as('agent');
    // Funded closes the case (423); Approved is an open stage now.
    expect((await run({ ...move, to: 'Funded' })).status).toBe(400);
    expect((await run({ ...move, caseId: OTHER })).status).toBe(400);
    expect((await run({ caseId: CASE }, 'case_request_docs')).status).toBe(400);
    expect(m.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('revise refuses while off, and bad edits before building anything', async () => {
    as('agent');
    const off = await revise(editedNote);
    expect(off.status).toBe(403);
    m.enabled = { enabled: true };
    expect((await revise({ ...editedNote, nonce: 'x' })).status).toBe(400);
    expect(
      (await revise({ ...editedNote, args: { caseId: OTHER, body: 'x' } }))
        .status
    ).toBe(400);
    expect(m.supabaseAdmin).not.toHaveBeenCalled();
  });
});
