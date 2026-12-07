// A review's AI report: refused to whoever the list refuses, 404 for a
// review RLS hides, 'none' at once for a review whose words were removed,
// 'hidden' (nothing logged, nothing read) for a call or chat the caller
// cannot open, and for a call the access-log row is written before the
// report is read: refused as not playable it is 'unavailable', refused
// by role it is 'hidden'.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  /** agent_review_can_open_chat's answer. */
  canOpenChat: vi.fn(),
  insert: vi.fn(),
  /** What happened, in order: 'log' and 'rpc:<fn>'. */
  steps: [] as string[],
  /** The review RLS shows (null: hidden). */
  review: null as Record<string, unknown> | null,
  /** The call and chat ids the caller's own client shows. */
  visible: new Set<string>(),
  access: { can_review: false, sees_all: true } as Record<string, boolean>,
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));
vi.mock('@/lib/pbx/admin', () => ({
  pbxServiceDb: () => ({
    from: (table: string) => ({
      insert: async (row: unknown) => {
        mocks.steps.push('log');
        return mocks.insert(table, row);
      },
      // The refusal's wording reads the recording row.
      select: () => {
        const q = {
          eq: () => q,
          maybeSingle: async () => ({ data: null, error: null }),
        };
        return q;
      },
    }),
  }),
}));

import { GET } from './route';

const A = '00000000-0000-4000-8000-00000000000a';
const HR = '00000000-0000-4000-8000-000000000001';
const REVIEW = '00000000-0000-4000-8000-000000000002';
const CALL = '00000000-0000-4000-8000-000000000003';
const CHAT = '00000000-0000-4000-8000-000000000004';
const INSIGHTS = { painPoints: ['Fees'] };
const COACHING = { score: 6, strengths: [], improvements: ['Listen'] };

/** The caller's own (RLS) client. */
function rls() {
  return {
    rpc: async (fn: string, args?: unknown) => {
      mocks.steps.push(`rpc:${fn}`);
      if (fn === 'agent_review_access')
        return { data: mocks.access, error: null };
      if (fn === 'agent_review_can_open_chat') return mocks.canOpenChat(args);
      return mocks.rpc(fn, args);
    },
    from: (table: string) => ({
      select: () => {
        const filters: Record<string, unknown> = {};
        const q = {
          eq: (col: string, v: unknown) => {
            filters[col] = v;
            return q;
          },
          in: async (_: string, ids: string[]) => ({
            data: ids
              .filter((id) => mocks.visible.has(id))
              .map((id) => ({ id })),
            error: null,
          }),
          maybeSingle: async () => {
            if (table === 'agent_reviews')
              return {
                data:
                  mocks.review &&
                  filters.id === mocks.review.id &&
                  filters.account_id === A
                    ? mocks.review
                    : null,
                error: null,
              };
            // visibleCall
            const id = filters.id as string;
            return {
              data: mocks.visible.has(id)
                ? {
                    id,
                    account_id: A,
                    recording_state: 'fetched',
                    started_at: '2026-12-01T10:00:00Z',
                    contact_id: null,
                    remote_number: null,
                  }
                : null,
              error: null,
            };
          },
        };
        return q;
      },
    }),
  };
}

function as(role: AccountRole) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return { accountId: A, userId: HR, role, supabase: rls() };
  });
}

const get = (id = REVIEW) =>
  GET(new Request(`https://crm.example.com/api/agent-reviews/${id}/report`), {
    params: Promise.resolve({ id }),
  });

const reportCalls = () =>
  mocks.rpc.mock.calls.filter(([fn]) => fn === 'agent_review_report');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.steps = [];
  mocks.access = { can_review: false, sees_all: true };
  mocks.review = {
    id: REVIEW,
    kind: 'call',
    call_id: CALL,
    conversation_id: null,
  };
  mocks.visible = new Set([CALL, CHAT]);
  mocks.insert.mockResolvedValue({ error: null });
  mocks.canOpenChat.mockResolvedValue({ data: true, error: null });
  mocks.rpc.mockResolvedValue({
    data: { insights: INSIGHTS, ai_coaching: COACHING },
    error: null,
  });
  as('agent');
});

describe('GET /api/agent-reviews/{id}/report', () => {
  it('refuses whoever the list refuses, before reading anything', async () => {
    mocks.access = { can_review: false, sees_all: false };
    const res = await get();
    expect(res.status).toBe(403);
    expect(mocks.steps).toEqual(['rpc:agent_review_access']);
  });

  it('is 400 for an id that is not a uuid', async () => {
    expect((await get('nope')).status).toBe(400);
    expect(reportCalls()).toHaveLength(0);
  });

  it('is 404 when RLS hides the review', async () => {
    mocks.review = null;
    const res = await get();
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(reportCalls()).toHaveLength(0);
  });

  it.each([
    ['call', { kind: 'call', call_id: CALL, conversation_id: null }, CALL],
    ['chat', { kind: 'chat', call_id: null, conversation_id: CHAT }, CHAT],
  ])(
    "is 'hidden' for a %s the caller cannot open: no log row, no rpc",
    async (_, review, target) => {
      mocks.review = { id: REVIEW, ...review };
      mocks.visible.delete(target);
      mocks.canOpenChat.mockResolvedValue({ data: false, error: null });
      const res = await get();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'hidden' });
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(reportCalls()).toHaveLength(0);
    }
  );

  it('writes the call access-log row before reading the report', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.insert).toHaveBeenCalledWith('call_access_log', {
      call_id: CALL,
      account_id: A,
      user_id: HR,
      action: 'transcript',
    });
    expect(mocks.steps.indexOf('log')).toBeGreaterThan(-1);
    expect(mocks.steps.indexOf('log')).toBeLessThan(
      mocks.steps.indexOf('rpc:agent_review_report')
    );
    expect(mocks.rpc).toHaveBeenCalledWith('agent_review_report', {
      p_review: REVIEW,
    });
  });

  it("answers 'unavailable' when the log refuses a recording that is not playable", async () => {
    mocks.insert.mockResolvedValue({
      error: { code: '55000', message: 'recording not playable' },
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'unavailable' });
    expect(reportCalls()).toHaveLength(0);
  });

  it("answers 'hidden' when the log refuses the caller's role (42501)", async () => {
    mocks.insert.mockResolvedValue({
      error: { code: '42501', message: 'role below agent' },
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'hidden' });
    expect(reportCalls()).toHaveLength(0);
  });

  it('still fails on any other log error', async () => {
    mocks.insert.mockResolvedValue({
      error: { code: 'XX000', message: 'boom' },
    });
    const res = await get();
    expect(res.status).toBe(403); // the mocked toErrorResponse
    expect(reportCalls()).toHaveLength(0);
  });

  it("answers 'none' for words removed: no visibility read, no log row, no rpc", async () => {
    mocks.review = {
      id: REVIEW,
      kind: 'call',
      call_id: CALL,
      conversation_id: null,
      words_removed_at: '2026-12-05T10:00:00Z',
    };
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'none' });
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(reportCalls()).toHaveLength(0);
    expect(mocks.steps).toEqual(['rpc:agent_review_access']);
  });

  describe('a chat review', () => {
    beforeEach(() => {
      mocks.review = {
        id: REVIEW,
        kind: 'chat',
        call_id: null,
        conversation_id: CHAT,
      };
    });

    it("asks agent_review_can_open_chat and is 'hidden' on false, no report rpc", async () => {
      mocks.canOpenChat.mockResolvedValue({ data: false, error: null });
      const res = await get();
      expect(await res.json()).toEqual({ status: 'hidden' });
      expect(mocks.canOpenChat).toHaveBeenCalledWith({ p_conversation: CHAT });
      expect(reportCalls()).toHaveLength(0);
    });

    it('reads the report on true, whatever a plain read of the chat shows', async () => {
      mocks.visible.delete(CHAT);
      const res = await get();
      expect(await res.json()).toMatchObject({ status: 'ok' });
      expect(mocks.canOpenChat).toHaveBeenCalledWith({ p_conversation: CHAT });
      expect(reportCalls()).toHaveLength(1);
    });

    it("answers 503 on a check error, without the database's text", async () => {
      mocks.canOpenChat.mockResolvedValue({
        data: null,
        error: { code: 'XX000', message: 'secret database words' },
      });
      const res = await get();
      expect(res.status).toBe(503);
      expect(JSON.stringify(await res.json())).not.toContain('secret');
      expect(reportCalls()).toHaveLength(0);
    });
  });

  it('writes no log row for a chat review', async () => {
    mocks.review = {
      id: REVIEW,
      kind: 'chat',
      call_id: null,
      conversation_id: CHAT,
    };
    const res = await get();
    expect(await res.json()).toMatchObject({ status: 'ok' });
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("answers 'none' when nothing is stored", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: null });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'none' });
  });

  it("answers 'ok' with the report", async () => {
    const res = await get();
    expect(await res.json()).toEqual({
      status: 'ok',
      insights: INSIGHTS,
      ai_coaching: COACHING,
    });
  });

  it("answers 503 on an rpc error, without the database's text", async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: 'XX000', message: 'secret database words' },
    });
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });
});
