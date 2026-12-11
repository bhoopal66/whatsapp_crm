import { expect, it } from 'vitest';

import { pickList } from './pick-list';

it('lists the newest first and the calls of under a minute last', () => {
  const call = (id: string, day: number, talk_seconds: number | null) => ({
    id,
    happened_at: `2026-12-0${day}T10:00:00+00:00`,
    direction: 'outbound',
    talk_seconds,
  });
  const chat = (id: string, day: number) => ({
    id,
    happened_at: `2026-12-0${day}T10:00:00+00:00`,
    agent_messages: 4,
  });
  const list = pickList({
    calls: [
      call('59 s', 9, 59),
      call('a minute', 4, 60),
      call('no length', 8, null),
      call('long', 6, 725),
      call('12 s', 7, 12),
    ],
    chats: [chat('old chat', 3), chat('new chat', 5)],
  });
  expect(list.map((i) => `${i.kind} ${i.id}`)).toEqual([
    'call long',
    'chat new chat',
    'call a minute',
    'chat old chat',
    'call 59 s',
    'call no length',
    'call 12 s',
  ]);
});
