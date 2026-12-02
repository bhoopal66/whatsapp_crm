// POST /api/v1/conversations/{id}/assign: needs conversations:assign;
// the assignee must be active staff who works chats; the write is a
// compare-and-set on the assignee just read; a stale expectation is 409
// unless the chat already holds the requested person.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  conv: null as null | Record<string, unknown>,
  profile: null as null | { user_id: string },
  updates: [] as { row: Record<string, unknown>; filters: string[] }[],
  written: [{ id: 'c' }] as unknown[],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));
vi.mock('@/lib/api/v1/conversations', () => ({
  CONVERSATION_COLUMNS: '*',
  loadChatTagLookup: vi.fn(async () => new Map()),
  serializeConversation: (c: Record<string, unknown>) => ({
    id: c.id,
    assigned_agent_id: c.assigned_agent_id,
  }),
}));

import { POST } from './route';

const CHAT = '44444444-4444-4444-8444-444444444444';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function db() {
  return {
    from(table: string) {
      let current: { row: Record<string, unknown>; filters: string[] } | null =
        null;
      const b: Record<string, unknown> = {};
      const note = (f: string) => {
        current?.filters.push(f);
        return b;
      };
      Object.assign(b, {
        select: () => b,
        in: () => b,
        eq: (col: string, v: unknown) => note(`eq:${col}=${v}`),
        is: (col: string, v: unknown) => note(`is:${col}=${v}`),
        update: (row: Record<string, unknown>) => {
          current = { row, filters: [] };
          m.updates.push(current);
          return b;
        },
        maybeSingle: async () => ({
          data: table === 'profiles' ? m.profile : m.conv,
          error: null,
        }),
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve({ data: m.written, error: null }).then(r),
      });
      return b;
    },
  };
}

const assign = (body: unknown) =>
  POST(
    new Request(`http://x/api/v1/conversations/${CHAT}/assign`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: CHAT }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.updates = [];
  m.written = [{ id: CHAT }];
  m.conv = { id: CHAT, assigned_agent_id: A };
  m.profile = { user_id: B };
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
});

describe('POST /api/v1/conversations/{id}/assign', () => {
  it('asks for conversations:assign and writes on the assignee it read', async () => {
    const res = await assign({ assigned_to: B });
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'conversations:assign'
    );
    expect(res.status).toBe(200);
    expect(m.updates).toHaveLength(1);
    expect(m.updates[0].row).toEqual({ assigned_agent_id: B });
    expect(m.updates[0].filters).toEqual(
      expect.arrayContaining([
        'eq:account_id=acct',
        'is:personal_owner_id=null',
        `eq:assigned_agent_id=${A}`,
      ])
    );
  });

  it('refuses an assignee who is not active staff, writing nothing', async () => {
    m.profile = null;
    expect((await assign({ assigned_to: B })).status).toBe(400);
    expect(m.updates).toEqual([]);
  });

  it('answers 409 on a stale expectation, but 200 when the chat already has the person', async () => {
    expect(
      (await assign({ assigned_to: B, expected_assigned_to: null })).status
    ).toBe(409);
    m.conv = { id: CHAT, assigned_agent_id: B };
    expect(
      (await assign({ assigned_to: B, expected_assigned_to: null })).status
    ).toBe(200);
    expect(m.updates).toEqual([]);
  });

  it('releases a chat without checking a person, and 404s a chat it cannot see', async () => {
    expect((await assign({ assigned_to: null })).status).toBe(200);
    expect(m.updates[0].row).toEqual({ assigned_agent_id: null });
    m.conv = null;
    expect((await assign({ assigned_to: B })).status).toBe(404);
  });

  it('answers 409 when another caller won between the read and the write', async () => {
    m.written = [];
    expect((await assign({ assigned_to: B })).status).toBe(409);
  });
});
