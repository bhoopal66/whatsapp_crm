// POST /api/v1/tasks: needs tasks:write; validates before writing; a
// task about a chat takes the chat's contact and assignee; a repeated
// idempotency key answers 200 with the first task instead of 201.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  createSystemTask: vi.fn(),
  rows: {} as Record<string, Record<string, unknown> | null>,
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));
vi.mock('@/lib/tasks/system', () => ({ createSystemTask: m.createSystemTask }));

import { POST } from './route';

const CHAT = '44444444-4444-4444-8444-444444444444';
const CONTACT = '55555555-5555-4555-8555-555555555555';
const AGENT = '66666666-6666-4666-8666-666666666666';

/** A query builder that answers maybeSingle/single from `m.rows[table]`. */
function db() {
  return {
    from(table: string) {
      const b = {
        select: () => b,
        eq: () => b,
        is: () => b,
        in: () => b,
        or: () => b,
        maybeSingle: async () => ({ data: m.rows[table] ?? null, error: null }),
        single: async () => ({ data: m.rows.tasks, error: null }),
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve({ data: [], error: null }).then(r),
      };
      return b;
    },
  };
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request('http://x/api/v1/tasks', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.requireApiKey.mockResolvedValue({
    accountId: 'acct',
    keyId: 'key-1',
    supabase: db(),
  });
  m.rows = {
    conversations: { contact_id: CONTACT, assigned_agent_id: AGENT },
    contacts: { id: CONTACT },
    profiles: { user_id: AGENT },
    tasks: {
      id: 't1',
      kind: 'follow_up',
      title: 'Follow up',
      status: 'open',
      source: 'api',
      assigned_to: AGENT,
      created_at: 'x',
      updated_at: 'x',
    },
  };
  m.createSystemTask.mockResolvedValue({ id: 't1', created: true });
});

describe('POST /api/v1/tasks', () => {
  it('asks for the tasks:write scope', async () => {
    await post({ title: 'x' });
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'tasks:write'
    );
  });

  it('fills the contact and assignee from the chat, and keys the source on the idempotency key', async () => {
    const res = await post(
      { title: '  Follow up  ', conversation_id: CHAT },
      { 'Idempotency-Key': 'abc-1' }
    );
    expect(res.status).toBe(201);
    expect(m.createSystemTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: 'Follow up',
        kind: 'follow_up',
        source: 'api',
        sourceRef: 'key:abc-1',
        conversationId: CHAT,
        contactId: CONTACT,
        assignedTo: AGENT,
      })
    );
  });

  it('answers 200 with the first task when the key was used before', async () => {
    m.createSystemTask.mockResolvedValue({ id: 't1', created: false });
    const res = await post({ title: 'x' }, { 'Idempotency-Key': 'abc-1' });
    expect(res.status).toBe(200);
    expect((await res.json()).data.id).toBe('t1');
  });

  it.each([
    [{}, /title/],
    [{ title: 'x', kind: 'journey' }, /kind/],
    [{ title: 'x', due_at: 'tomorrow' }, /due_at/],
    // Date.parse read these as the year 400 and as 2 March.
    [{ title: 'x', due_at: 'x+0400' }, /due_at/],
    [{ title: 'x', due_at: '2026-02-30T09:00:00Z' }, /due_at/],
    [{ title: 'x', due_at: 'Dec 5 2026 z' }, /due_at/],
    [{ title: 'x', deal_id: 'nope' }, /deal_id/],
    [{ title: 'x', note: 'n'.repeat(4001) }, /note/],
  ])('refuses %j without writing', async (body, message) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(message);
    expect(m.createSystemTask).not.toHaveBeenCalled();
  });

  it('refuses a chat outside the workspace (or personal) and an unknown assignee', async () => {
    m.rows.conversations = null;
    expect((await post({ title: 'x', conversation_id: CHAT })).status).toBe(
      400
    );
    m.rows.profiles = null;
    expect((await post({ title: 'x', assigned_to: AGENT })).status).toBe(400);
    expect(m.createSystemTask).not.toHaveBeenCalled();
  });
});
