import { describe, expect, it } from 'vitest';

import type { AccountRole } from '@/lib/auth/roles';
import { narrowsToMyChats, wideInboxPath } from './my-chats';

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
