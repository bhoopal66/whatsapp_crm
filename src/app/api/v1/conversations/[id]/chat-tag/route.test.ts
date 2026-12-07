// PUT /api/v1/conversations/{id}/chat-tag: needs conversations:tag; a
// personal or foreign chat is 404; a stale expected tag (409) and a bad
// body (400) write nothing; a change goes through the inbox header's
// compare-and-set writer, clears Jev's suggestion and runs the chat tag
// automations after the response; a write that changes nothing runs none.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  write: vi.fn(),
  clear: vi.fn(),
  dispatch: vi.fn(),
  after: vi.fn(),
  conv: null as Record<string, unknown> | null,
  tags: [] as { id: string; parent_id: string | null }[],
  calls: [] as [string, unknown[]][],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));
vi.mock('@/lib/chat-tags/server', () => ({
  writeConversationChatTags: m.write,
}));
vi.mock('@/lib/chat-tags/clear-suggestion', () => ({
  clearTagSuggestion: m.clear,
}));
vi.mock('@/lib/automations/chat-tag-dispatch', () => ({
  dispatchChatTagSet: m.dispatch,
}));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: m.after,
}));

import { PUT } from './route';

const CONV = '11111111-1111-4111-8111-111111111111';
const TAG = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      for (const f of ['eq', 'is', 'in'])
        b[f] = (...args: unknown[]) => {
          m.calls.push([`${table}.${f}`, args]);
          return b;
        };
      Object.assign(b, {
        select: () => b,
        maybeSingle: async () => ({ data: m.conv, error: null }),
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve({
            data: table === 'chat_tags' ? m.tags : [],
            error: null,
          }).then(r),
      });
      return b;
    },
  };
}

const put = (body: unknown, id = CONV) =>
  PUT(
    new Request(`http://x/api/v1/conversations/${id}/chat-tag`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.calls = [];
  m.conv = {
    id: CONV,
    contact_id: 'c1',
    status: 'open',
    chat_tag_id: null,
    chat_sub_tag_id: null,
    created_at: 'x',
    updated_at: 'x',
    contact: null,
  };
  m.tags = [
    { id: TAG, parent_id: null },
    { id: OTHER, parent_id: TAG },
  ];
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
  m.write.mockResolvedValue({
    ok: true,
    conversationId: CONV,
    contactId: 'c1',
    previous: { chat_tag_id: null, chat_sub_tag_id: null },
    saved: { chat_tag_id: TAG, chat_sub_tag_id: null },
  });
});

describe('PUT /api/v1/conversations/{id}/chat-tag', () => {
  it('tags the chat with conversations:tag through the header writer', async () => {
    const res = await put({ chat_tag_id: TAG });
    expect(res.status).toBe(200);
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'conversations:tag'
    );
    expect(m.write).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'acct',
      conversationId: CONV,
      next: { chat_tag_id: TAG },
    });
    expect(m.clear).toHaveBeenCalledWith('acct', CONV);
    expect(m.after).toHaveBeenCalledTimes(1);
    await m.after.mock.calls[0][0]();
    expect(m.dispatch).toHaveBeenCalledWith({
      accountId: 'acct',
      contactId: 'c1',
      conversationId: CONV,
      previous: { chat_tag_id: null, chat_sub_tag_id: null },
      saved: { chat_tag_id: TAG, chat_sub_tag_id: null },
    });
  });

  it('reads only a non-personal chat of the key account', async () => {
    await put({ chat_tag_id: TAG });
    expect(m.calls).toContainEqual([
      'conversations.eq',
      ['account_id', 'acct'],
    ]);
    expect(m.calls).toContainEqual([
      'conversations.is',
      ['personal_owner_id', null],
    ]);
  });

  it('answers 404 for a chat it cannot find, writing nothing', async () => {
    m.conv = null;
    expect((await put({ chat_tag_id: TAG })).status).toBe(404);
    expect((await put({ chat_tag_id: TAG }, 'nope')).status).toBe(404);
    expect(m.write).not.toHaveBeenCalled();
  });

  it('refuses a bad body without writing', async () => {
    const res = await put({ chat_tag_id: 'Interested' });
    expect(res.status).toBe(400);
    expect(m.write).not.toHaveBeenCalled();
  });

  it('refuses a stale expected tag (409) without writing', async () => {
    // The writer judges `expected` on the read its compare-and-set uses
    // and reports a conflict instead of writing.
    m.conv!.chat_tag_id = OTHER;
    m.write.mockResolvedValue({ ok: false, reason: 'conflict' });
    const res = await put({ chat_tag_id: TAG, expected_chat_tag_id: null });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('conflict');
    expect(m.write).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ expectedChatTagId: null })
    );
    expect(m.clear).not.toHaveBeenCalled();
    expect(m.after).not.toHaveBeenCalled();
  });

  it("answers 409 for a tag changed after the route's own read", async () => {
    // The route still reads the chat untagged, as the caller expects;
    // the tag moves before the writer reads it.
    m.write.mockResolvedValue({ ok: false, reason: 'conflict' });
    const res = await put({ chat_tag_id: TAG, expected_chat_tag_id: null });
    expect(res.status).toBe(409);
    expect(m.clear).not.toHaveBeenCalled();
    expect(m.after).not.toHaveBeenCalled();
  });

  it('lets a write through when someone already set the same tag', async () => {
    m.conv!.chat_tag_id = TAG;
    m.write.mockResolvedValue({
      ok: true,
      conversationId: CONV,
      contactId: 'c1',
      previous: { chat_tag_id: TAG, chat_sub_tag_id: null },
      saved: { chat_tag_id: TAG, chat_sub_tag_id: null },
    });
    const res = await put({ chat_tag_id: TAG, expected_chat_tag_id: null });
    expect(res.status).toBe(200);
    // Nothing changed: no suggestion cleared, no automations.
    expect(m.clear).not.toHaveBeenCalled();
    expect(m.after).not.toHaveBeenCalled();
  });

  it('refuses a main tag that is unknown or a sub-tag, without writing', async () => {
    m.tags = [];
    expect((await put({ chat_tag_id: TAG })).status).toBe(400);
    m.tags = [{ id: OTHER, parent_id: TAG }];
    const res = await put({ chat_tag_id: OTHER });
    expect(res.status).toBe(400);
    expect(m.write).not.toHaveBeenCalled();
    expect(m.calls).toContainEqual(['chat_tags.eq', ['account_id', 'acct']]);
  });

  it('refuses a sub-tag of another main tag rather than dropping it', async () => {
    const MAIN2 = '44444444-4444-4444-8444-444444444444';
    m.tags = [
      { id: MAIN2, parent_id: null },
      { id: OTHER, parent_id: TAG },
    ];
    const res = await put({ chat_tag_id: MAIN2, chat_sub_tag_id: OTHER });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe(
      "'chat_sub_tag_id' must be a sub-tag of the chat tag given"
    );
    expect(m.write).not.toHaveBeenCalled();
  });

  it('clears without reading tags', async () => {
    m.tags = [];
    expect((await put({ chat_tag_id: null })).status).toBe(200);
    expect(m.write).toHaveBeenCalled();
  });

  it("maps the guard's refusal of a tag pair to 400", async () => {
    m.write.mockResolvedValue({ ok: false, reason: 'invalid' });
    const res = await put({ chat_tag_id: TAG, chat_sub_tag_id: OTHER });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('bad_request');
    expect(m.after).not.toHaveBeenCalled();
  });
});
