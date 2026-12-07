// The panel's routes refuse while the workspace switch is off (343), for
// every role, before reading the chat, the AI key or calling a model; and
// a viewer is refused even while it is on.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  loadAiConfig: vi.fn(),
  generateReply: vi.fn(),
  supabaseAdmin: vi.fn(),
  enabled: null as unknown,
  convReads: 0,
  conv: null as unknown,
  execute: vi.fn(),
  hold: vi.fn(),
  brainAvailable: vi.fn(),
  loadSuggestRefs: vi.fn(),
  revise: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: m.loadAiConfig }));
vi.mock('@/lib/ai/generate', () => ({ generateReply: m.generateReply }));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: m.supabaseAdmin }));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: vi.fn(async () => {}),
  logFailedAiUsage: vi.fn(async () => {}),
}));
// The guarded router and the brain port are faked at their boundary: the
// route's own control flow (what it searches, what it keeps, what it
// passes on) is what these tests pin.
vi.mock('@/lib/chat-assist/router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/chat-assist/router')>()),
  createChatAssistRouter: () => ({
    router: { execute: m.execute },
    nonces: new Map(),
  }),
  holdActions: m.hold,
}));
vi.mock('@/lib/chat-assist/brain-server', () => ({
  chatAssistBrainPort: () => ({}),
}));
vi.mock('@/lib/chat-assist/brain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/chat-assist/brain')>()),
  chatAssistBrainAvailable: m.brainAvailable,
}));
vi.mock('@/lib/chat-assist/refs', () => ({
  loadSuggestRefs: m.loadSuggestRefs,
}));
vi.mock('@/lib/chat-assist/revise', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/chat-assist/revise')>()),
  reviseHeld: m.revise,
}));

import { POST } from './route';
import { POST as REVISE } from './revise/route';
import { POST as RUN } from './run/route';

const USER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CHAT = '44444444-4444-4444-8444-444444444444';
const PENDING = '33333333-3333-4333-8333-333333333333';

/** The caller's client: the switch row, and a count of chat reads. */
function rls() {
  const q = (table: string) => {
    const b = {
      select: () => b,
      eq: () => b,
      order: () => b,
      limit: () => b,
      maybeSingle: async () => {
        if (table === 'inbox_assistant_settings')
          return { data: m.enabled, error: null };
        m.convReads++;
        return { data: m.conv, error: null };
      },
    };
    return b;
  };
  return { from: q, rpc: vi.fn() };
}

const ask = (task = 'summary') =>
  POST(
    new Request(`http://x/api/assist/chat/${CHAT}`, {
      method: 'POST',
      body: JSON.stringify({ task }),
    }),
    { params: Promise.resolve({ conversationId: CHAT }) }
  );
const run = () =>
  RUN(
    new Request(`http://x/api/assist/chat/${CHAT}/run`, {
      method: 'POST',
      body: JSON.stringify({
        pendingId: PENDING,
        tool: 'chat_add_note',
        args: { conversationId: CHAT, body: 'x' },
      }),
    }),
    { params: Promise.resolve({ conversationId: CHAT }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.convReads = 0;
  m.enabled = null;
  m.conv = null;
});

const as = (role: string) =>
  m.getCurrentAccount.mockResolvedValue({
    supabase: rls(),
    userId: USER,
    accountId: ACCOUNT,
    role,
  });

describe('the chat assistant switch', () => {
  it.each(['owner', 'admin', 'team_leader', 'agent'])(
    'refuses a %s while the switch is off (no row)',
    async (role) => {
      as(role);
      for (const res of [await ask(), await run()]) {
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe('chat_assist_off');
      }
      expect(m.convReads).toBe(0);
      expect(m.loadAiConfig).not.toHaveBeenCalled();
      expect(m.generateReply).not.toHaveBeenCalled();
      expect(m.supabaseAdmin).not.toHaveBeenCalled();
    }
  );

  it('refuses while the row says off', async () => {
    as('admin');
    m.enabled = { enabled: false };
    const res = await ask();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('chat_assist_off');
    expect(m.generateReply).not.toHaveBeenCalled();
  });

  it('refuses a viewer even while on', async () => {
    as('viewer');
    m.enabled = { enabled: true };
    const res = await ask();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('chat_assist_role');
    expect(m.generateReply).not.toHaveBeenCalled();
  });

  it('goes on to read the chat once on, for an agent', async () => {
    as('agent');
    m.enabled = { enabled: true };
    const res = await ask();
    // The fake chat is not found: past the gate, before any model call.
    expect(res.status).toBe(404);
    expect(m.convReads).toBe(1);
    expect(m.generateReply).not.toHaveBeenCalled();
  });

  it('takes the restart task through the same gate', async () => {
    as('agent');
    expect((await ask('restart')).status).toBe(403);
    m.enabled = { enabled: true };
    expect((await ask('restart')).status).toBe(404);
    expect((await ask('nudge')).status).toBe(400);
    expect(m.generateReply).not.toHaveBeenCalled();
  });
});

// ---- suggest and the second brain -------------------------------------

const ITEM1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ITEM2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const ITEM3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const CASE1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const CASE2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

const hit = (
  itemId: string,
  snippet: string,
  status: 'current' | 'replaced',
  caseId: string | null
) => ({
  itemId,
  snippet,
  sourceKind: 'note',
  caseId,
  score: 0.9,
  aiGenerated: false,
  citation: { kind: 'note', id: itemId },
  status,
  replacedAt: status === 'replaced' ? '2026-01-02T00:00:00Z' : null,
  olderVersions: [],
  undoable: false,
});
const OLD = hit(ITEM1, 'STALE-FACT prefers email', 'replaced', CASE1);
const NEW1 = hit(ITEM2, 'FIRST-CURRENT prefers Arabic', 'current', CASE1);
const NEW2 = hit(ITEM3, 'SECOND-CURRENT lives in Doha', 'current', CASE2);

const ROW = (sender: string, text: string | null) => ({
  sender_type: sender,
  content_type: 'text',
  content_text: text,
  created_at: '2026-01-01T00:00:00Z',
  status: 'sent',
});
const REMEMBER = (replaces?: string) =>
  JSON.stringify({
    actions: [
      {
        type: 'remember',
        text: 'Customer now prefers WhatsApp calls',
        ...(replaces ? { replaces } : {}),
        why: 'They said so',
      },
    ],
  });

let seq = 0;
/** One suggest request, the brain and the search answer set by the case. */
async function suggest(opts: {
  brainOn?: boolean;
  rows?: unknown[];
  search?: () => unknown;
  answer?: string;
}) {
  const user = `11111111-1111-4111-8111-${String(++seq).padStart(12, '0')}`;
  m.getCurrentAccount.mockResolvedValue({
    supabase: rls(),
    userId: user,
    accountId: ACCOUNT,
    role: 'agent',
  });
  m.enabled = { enabled: true };
  m.conv = {
    id: CHAT,
    assigned_agent_id: null,
    chat_tag_id: null,
    chat_sub_tag_id: null,
    campaign_broadcast_id: null,
    personal_owner_id: null,
    contact: { name: 'Sara' },
  };
  m.loadAiConfig.mockResolvedValue({
    provider: 'openai',
    model: 'x',
    systemPrompt: '',
  });
  m.supabaseAdmin.mockReturnValue({});
  m.loadSuggestRefs.mockResolvedValue({ tags: [], members: [] });
  // The search tool's own check answers yes either way, so a skipped
  // search is the route's `brainOn` condition alone, not that check.
  m.brainAvailable.mockImplementation(
    async (_port: unknown, purpose: string) =>
      purpose === 'brain_search' ? true : (opts.brainOn ?? true)
  );
  m.generateReply.mockResolvedValue({
    text: opts.answer ?? '{"actions":[]}',
    usage: {},
  });
  m.hold.mockImplementation(
    async (_a: unknown, _c: unknown, planned: unknown[]) =>
      (planned as { tool: string; args: unknown }[]).map((p) => ({
        status: 'pending',
        tool: p.tool,
        args: p.args,
      }))
  );
  m.execute.mockImplementation(
    async (_ctx: unknown, call: { tool: string }) => {
      if (call.tool === 'chat_read')
        return {
          status: 'ok',
          result: opts.rows ?? [ROW('customer', 'Please call me on WhatsApp')],
        };
      if (call.tool === 'brain_search')
        return opts.search ? opts.search() : { status: 'ok', result: [NEW1] };
      throw new Error(`unexpected tool ${call.tool}`);
    }
  );
  return ask('suggest');
}
const searches = () =>
  m.execute.mock.calls.filter(([, c]) => c.tool === 'brain_search');
const promptSent = () => JSON.stringify(m.generateReply.mock.calls[0]?.[0]);
const planned = () =>
  m.hold.mock.calls[0]?.[2] as { tool: string; args: unknown }[];

describe('suggest searches the second brain once', () => {
  it('(a) does not search while the brain is off', async () => {
    const res = await suggest({ brainOn: false });
    expect(res.status).toBe(200);
    expect(searches()).toHaveLength(0);
    expect(promptSent()).not.toContain('FIRST-CURRENT');
  });

  it('searches the customer text by contact when the brain is on', async () => {
    const res = await suggest({});
    expect(res.status).toBe(200);
    expect(searches()).toHaveLength(1);
    expect(searches()[0]?.[1].args).toEqual({
      conversationId: CHAT,
      query: 'Please call me on WhatsApp',
      byContact: true,
    });
  });

  it('(b) does not search when the customer has written no text', async () => {
    const res = await suggest({
      rows: [
        ROW('agent', 'Hello'),
        ROW('customer', '   '),
        ROW('customer', null),
      ],
    });
    expect(res.status).toBe(200);
    expect(searches()).toHaveLength(0);
  });

  it.each([
    ['throws', () => Promise.reject(new Error('boom'))],
    ['is denied', () => ({ status: 'denied', reason: 'RATE_LIMITED' })],
  ])(
    '(c) still answers with its cards when the search %s',
    async (_n, search) => {
      const res = await suggest({ search, answer: REMEMBER() });
      expect(res.status).toBe(200);
      const { cards } = await res.json();
      expect(cards).toHaveLength(1);
      expect(cards[0].tool).toBe('brain_remember');
      expect(searches()).toHaveLength(1);
      expect(promptSent()).not.toContain('<brain>');
    }
  );

  it('(d) passes on only the current hits, to the prompt and the plan', async () => {
    const res = await suggest({
      search: () => ({ status: 'ok', result: [OLD, NEW1, NEW2] }),
      answer: REMEMBER('B2'),
    });
    expect(res.status).toBe(200);
    const sent = promptSent();
    expect(sent).toContain('FIRST-CURRENT');
    expect(sent).toContain('SECOND-CURRENT');
    expect(sent).not.toContain('STALE-FACT');
    // B2 is the second CURRENT hit: the replaced one took no ordinal.
    expect(planned()[0]?.args).toMatchObject({
      replacesItemId: ITEM3,
      caseId: CASE2,
    });
  });

  it('(e) holds a remember that replaces the first current hit', async () => {
    const res = await suggest({
      search: () => ({ status: 'ok', result: [OLD, NEW1, NEW2] }),
      answer: REMEMBER('B1'),
    });
    const { cards } = await res.json();
    expect(cards).toHaveLength(1);
    expect(cards[0].tool).toBe('brain_remember');
    expect(cards[0].args).toEqual({
      conversationId: CHAT,
      text: 'Customer now prefers WhatsApp calls',
      replacesItemId: ITEM2,
      caseId: CASE1,
    });
  });
});

// ---- never in a personal chat -----------------------------------------

const OWNER = '55555555-5555-4555-8555-555555555555';
const NONCE = 'a'.repeat(20);
const NOTE = { conversationId: CHAT, body: 'x' };

const post = (body: Record<string, unknown>) =>
  POST(
    new Request(`http://x/api/assist/chat/${CHAT}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ conversationId: CHAT }) }
  );
const revise = () =>
  REVISE(
    new Request(`http://x/api/assist/chat/${CHAT}/revise`, {
      method: 'POST',
      body: JSON.stringify({
        pendingId: PENDING,
        nonce: NONCE,
        tool: 'chat_add_note',
        args: NOTE,
      }),
    }),
    { params: Promise.resolve({ conversationId: CHAT }) }
  );

/** The switch on, the chat as given (null: not readable), the rest fine. */
function chatIs(personalOwnerId: string | null | 'unreadable') {
  m.getCurrentAccount.mockResolvedValue({
    supabase: rls(),
    userId: `11111111-1111-4111-8111-${String(++seq).padStart(12, '0')}`,
    accountId: ACCOUNT,
    role: 'admin',
  });
  m.enabled = { enabled: true };
  m.conv =
    personalOwnerId === 'unreadable'
      ? null
      : {
          id: CHAT,
          assigned_agent_id: null,
          chat_tag_id: null,
          chat_sub_tag_id: null,
          campaign_broadcast_id: null,
          personal_owner_id: personalOwnerId,
          contact: { name: 'Sara' },
        };
  m.loadAiConfig.mockResolvedValue({
    provider: 'openai',
    model: 'x',
    systemPrompt: '',
  });
  m.supabaseAdmin.mockReturnValue({});
  m.loadSuggestRefs.mockResolvedValue({ tags: [], members: [] });
  m.brainAvailable.mockResolvedValue(false);
  m.generateReply.mockResolvedValue({ text: 'A summary', usage: {} });
  m.hold.mockResolvedValue([]);
  m.execute.mockImplementation(async (_ctx: unknown, call: { tool: string }) =>
    call.tool === 'chat_read'
      ? { status: 'ok', result: [ROW('customer', 'Hello there')] }
      : { status: 'ok', result: { ok: true } }
  );
  m.revise.mockResolvedValue({ ok: true, pendingId: PENDING, nonce: NONCE });
}

describe('the assistant refuses a personal chat', () => {
  it.each([
    { task: 'summary' },
    { task: 'draft' },
    { task: 'ask', question: 'What is missing?' },
    { task: 'suggest' },
    { task: 'restart', force: true },
  ])('main route: $task → 409 personal_chat, no model call', async (body) => {
    chatIs(OWNER);
    const res = await post(body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'The Assistant is not available in a personal chat.',
      code: 'personal_chat',
    });
    expect(m.convReads).toBe(1);
    expect(m.loadAiConfig).not.toHaveBeenCalled();
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.generateReply).not.toHaveBeenCalled();
  });

  it('main route: a company chat still goes through', async () => {
    chatIs(null);
    const res = await post({ task: 'summary' });
    expect(res.status).toBe(200);
    expect((await res.json()).text).toBe('A summary');
    expect(m.generateReply).toHaveBeenCalledTimes(1);
  });

  it('run: 409 personal_chat, nothing consumed, no handler', async () => {
    chatIs(OWNER);
    const res = await run();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('personal_chat');
    expect(m.convReads).toBe(1);
    // The guarded router is what consumes the pending action and runs
    // the handler: it is never reached.
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('run: a company chat still runs the confirmed action', async () => {
    chatIs(null);
    const res = await run();
    expect(res.status).toBe(200);
    expect(m.execute).toHaveBeenCalledTimes(1);
    expect(m.execute.mock.calls[0]?.[1]).toMatchObject({
      tool: 'chat_add_note',
      pendingId: PENDING,
    });
  });

  it('revise: 409 personal_chat, the held proposal untouched', async () => {
    chatIs(OWNER);
    const res = await revise();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('personal_chat');
    expect(m.revise).not.toHaveBeenCalled();
    expect(m.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('revise: a company chat still revises', async () => {
    chatIs(null);
    const res = await revise();
    expect(res.status).toBe(200);
    expect(m.revise).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['run', run],
    ['revise', revise],
  ])('%s: a chat the caller cannot read is 404', async (_n, call) => {
    chatIs('unreadable');
    const res = await call();
    expect(res.status).toBe(404);
    expect(m.execute).not.toHaveBeenCalled();
    expect(m.revise).not.toHaveBeenCalled();
  });
});
