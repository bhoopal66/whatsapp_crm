import { expect, it } from 'vitest';

import { contactThreadFrom, type ThreadRow } from './contact-thread';

const chat = (over: Partial<ThreadRow> = {}): ThreadRow => ({
  contact_id: 'c1',
  channel_id: null,
  send_channel_id: null,
  chat_tag_id: null,
  chat_sub_tag_id: null,
  ...over,
});
const last = { sender_type: 'bot', created_at: '2026-12-16T06:00:00Z' };

it('a chat without a number of its own is on the one it was written to from', () => {
  expect(contactThreadFrom([chat()], 'c1', last, 'n2', null)).toMatchObject({
    home: 'n2',
    last: { at: last.created_at, byCustomer: false },
  });
  expect(
    contactThreadFrom([chat({ channel_id: 'n1' })], 'c1', last, 'n2', null).home
  ).toBe('n1');
  expect(contactThreadFrom([chat()], 'c1', last, null, null).home).toBeNull();
});
