// GET /api/v1/conversations: the filters reach the query (assignee, chat
// tag, last message, unread), personal chats stay out, and a bad filter
// is a 400 before any query.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  calls: [] as [string, string, unknown[]][],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { GET } from './route';

const U = '33333333-3333-4333-8333-333333333333';

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      for (const f of [
        'eq',
        'is',
        'gt',
        'gte',
        'or',
        'order',
        'limit',
        'select',
      ])
        b[f] = (...args: unknown[]) => {
          m.calls.push([table, f, args]);
          return b;
        };
      b.then = (r: (v: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(r);
      return b;
    },
  };
}

const get = (q = '') => GET(new Request(`http://x/api/v1/conversations${q}`));
const has = (f: string, args: unknown[]) =>
  m.calls.some(
    ([t, ff, a]) =>
      t === 'conversations' &&
      ff === f &&
      JSON.stringify(a) === JSON.stringify(args)
  );

beforeEach(() => {
  m.calls = [];
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
});

describe('GET /api/v1/conversations filters', () => {
  it('keeps personal chats out and scopes to the account', async () => {
    expect((await get()).status).toBe(200);
    expect(has('eq', ['account_id', 'acct'])).toBe(true);
    expect(has('is', ['personal_owner_id', null])).toBe(true);
  });

  it('filters by assignee, tag, sub-tag, last message and unread', async () => {
    await get(
      `?assigned_to=${U}&chat_tag_id=${U}&chat_sub_tag_id=${U}&last_message_since=2026-12-05T00:00:00Z&unread=true`
    );
    expect(has('eq', ['assigned_agent_id', U])).toBe(true);
    expect(has('eq', ['chat_tag_id', U])).toBe(true);
    expect(has('eq', ['chat_sub_tag_id', U])).toBe(true);
    expect(has('gte', ['last_message_at', '2026-12-05T00:00:00.000Z'])).toBe(
      true
    );
    expect(has('gt', ['unread_count', 0])).toBe(true);
  });

  it('reads none as unassigned and untagged', async () => {
    await get('?assigned_to=none&chat_tag_id=none');
    expect(has('is', ['assigned_agent_id', null])).toBe(true);
    expect(has('is', ['chat_tag_id', null])).toBe(true);
  });

  it('refuses a bad filter before any query', async () => {
    const res = await get('?assigned_to=sara');
    expect(res.status).toBe(400);
    expect(m.calls).toEqual([]);
  });
});
