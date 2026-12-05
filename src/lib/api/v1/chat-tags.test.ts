// Chat tags in the public API: the tree a client picks from, and the
// PUT body, which follows the inbox header's rules.
import { describe, expect, it } from 'vitest';

import { apiChatTagTree, parseChatTagPut } from './chat-tags';
import type { ChatTag } from '@/types';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const S = '33333333-3333-4333-8333-333333333333';

const tag = (over: Partial<ChatTag>): ChatTag => ({
  id: A,
  account_id: 'acct',
  parent_id: null,
  name: 'Interested',
  color: '#16a34a',
  sub_tag_title: null,
  ai_hint: null,
  position: 0,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
  ...over,
});

describe('apiChatTagTree', () => {
  it('nests sub-tags under their main tag, in display order', () => {
    const tree = apiChatTagTree([
      tag({ id: B, name: 'Not now', position: 1 }),
      tag({ id: S, parent_id: A, name: 'ADCB', color: '#000000' }),
      tag({
        id: A,
        position: 0,
        sub_tag_title: ' Bank ',
        ai_hint: ' Asked for a quote ',
      }),
    ]);
    expect(tree).toEqual([
      {
        id: A,
        name: 'Interested',
        color: '#16a34a',
        hint: 'Asked for a quote',
        sub_tag_title: 'Bank',
        sub_tags: [{ id: S, name: 'ADCB', color: '#000000' }],
      },
      {
        id: B,
        name: 'Not now',
        color: '#16a34a',
        hint: null,
        sub_tag_title: null,
        sub_tags: [],
      },
    ]);
  });

  it('leaves out a sub-tag whose main tag is gone', () => {
    expect(apiChatTagTree([tag({ id: S, parent_id: B })])).toEqual([]);
  });
});

describe('parseChatTagPut', () => {
  it('reads a main tag alone, keeping the sub-tag rule to the writer', () => {
    expect(parseChatTagPut({ chat_tag_id: A })).toEqual({
      ok: true,
      request: { next: { chat_tag_id: A } },
    });
  });

  it('reads a main tag with its sub-tag and the tag the caller saw', () => {
    expect(
      parseChatTagPut({
        chat_tag_id: A,
        chat_sub_tag_id: S,
        expected_chat_tag_id: null,
      })
    ).toEqual({
      ok: true,
      request: { next: { chat_tag_id: A, chat_sub_tag_id: S }, expected: null },
    });
  });

  it('reads a clear', () => {
    expect(parseChatTagPut({ chat_tag_id: null })).toEqual({
      ok: true,
      request: { next: { chat_tag_id: null } },
    });
  });

  it.each([
    [null, 'The body must be a JSON object'],
    [{}, "'chat_tag_id' is required: a chat tag id, or null to clear"],
    [
      { chat_tag_id: 'Interested' },
      "'chat_tag_id' is required: a chat tag id, or null to clear",
    ],
    [
      { chat_tag_id: A, chat_sub_tag_id: 'ADCB' },
      "'chat_sub_tag_id' must be a sub-tag id or null",
    ],
    [{ chat_tag_id: null, chat_sub_tag_id: S }, 'A sub-tag needs a main tag'],
    [
      { chat_tag_id: A, expected_chat_tag_id: 5 },
      "'expected_chat_tag_id' must be a chat tag id or null",
    ],
    [{ chat_tag_id: A, status: 'closed' }, "Unknown field 'status'"],
  ])('refuses %j', (body, message) => {
    expect(parseChatTagPut(body)).toEqual({ ok: false, message });
  });
});
