import { describe, expect, it } from 'vitest';

import type { AccountRole } from '@/lib/auth/roles';
import { isMyChatsEmpty, narrowsToMyChats, wideInboxPath } from './my-chats';

describe('narrowsToMyChats / wideInboxPath', () => {
  it.each<AccountRole>(['owner', 'admin', 'team_leader'])(
    '%s: /inbox is My chats, the wide list is /team-inbox',
    (role) => {
      expect(narrowsToMyChats(role)).toBe(true);
      expect(wideInboxPath(role)).toBe('/team-inbox');
    }
  );

  it.each<AccountRole | null>(['agent', 'viewer', 'bank_guest', null])(
    '%s: /inbox is not narrowed and is the wide list',
    (role) => {
      expect(narrowsToMyChats(role)).toBe(false);
      expect(wideInboxPath(role)).toBe('/inbox');
    }
  );
});

describe('isMyChatsEmpty', () => {
  it('a narrowed list with nothing typed and no filter on', () => {
    expect(isMyChatsEmpty('u1', '', true)).toBe(true);
    expect(isMyChatsEmpty('u1', '   ', true)).toBe(true);
  });

  it('not while a search or a filter is what emptied the list', () => {
    expect(isMyChatsEmpty('u1', 'sara', true)).toBe(false);
    expect(isMyChatsEmpty('u1', '', false)).toBe(false);
  });

  it('never for a list that is not narrowed (an agent, the Team view)', () => {
    expect(isMyChatsEmpty(null, '', true)).toBe(false);
  });
});
