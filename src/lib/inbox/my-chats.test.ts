import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { AccountRole } from '@/lib/auth/roles';
import {
  myChatsEmpty,
  myChatsUserId,
  narrowsToMyChats,
  showsInboxViewSwitch,
  wideInboxPath,
} from './my-chats';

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

const PLAIN = { teamView: false, departmentView: false, campaignView: false };

describe('myChatsUserId', () => {
  it.each<AccountRole>(['owner', 'admin', 'team_leader'])(
    '%s on the plain /inbox is narrowed to themselves',
    (role) => {
      expect(myChatsUserId(role, 'u1', PLAIN)).toBe('u1');
    }
  );

  it.each<AccountRole | null>(['agent', 'viewer', 'bank_guest', null])(
    '%s is never narrowed',
    (role) => {
      expect(myChatsUserId(role, 'u1', PLAIN)).toBeNull();
    }
  );

  it('the Team view and a department inbox are the wide lists', () => {
    expect(
      myChatsUserId('owner', 'u1', { ...PLAIN, teamView: true })
    ).toBeNull();
    expect(
      myChatsUserId('team_leader', 'u1', { ...PLAIN, departmentView: true })
    ).toBeNull();
  });

  it('the Campaign inbox is not narrowed: its chats are assigned to nobody', () => {
    expect(
      myChatsUserId('owner', 'u1', { ...PLAIN, campaignView: true })
    ).toBeNull();
    expect(
      myChatsUserId('admin', 'u1', { ...PLAIN, campaignView: true })
    ).toBeNull();
  });

  it('an unknown person is not narrowed to nobody by mistake', () => {
    expect(myChatsUserId('owner', null, PLAIN)).toBeNull();
  });
});

describe('myChatsEmpty', () => {
  it('nothing typed and no filter on: nothing is assigned to this person', () => {
    expect(myChatsEmpty('u1', '', true)).toBe('nothing-assigned');
    expect(myChatsEmpty('u1', '   ', true)).toBe('nothing-assigned');
  });

  it('a search that found nothing here points at the Team view, filter or not', () => {
    expect(myChatsEmpty('u1', 'sara', true)).toBe('no-match');
    expect(myChatsEmpty('u1', 'sara', false)).toBe('no-match');
  });

  it('a filter that emptied the list keeps the plain sentence', () => {
    expect(myChatsEmpty('u1', '', false)).toBeNull();
  });

  it('never for a list that is not narrowed (an agent, the Team view)', () => {
    expect(myChatsEmpty(null, '', true)).toBeNull();
    expect(myChatsEmpty(null, 'sara', true)).toBeNull();
  });
});

describe('showsInboxViewSwitch', () => {
  it('the Inbox and the Team inbox carry the switch', () => {
    expect(showsInboxViewSwitch({ hrHeader: false, campaignOnly: false })).toBe(
      true
    );
  });

  it('an HR inbox has its own header instead', () => {
    expect(showsInboxViewSwitch({ hrHeader: true, campaignOnly: false })).toBe(
      false
    );
  });

  it('the Campaign inbox is neither My chats nor Team', () => {
    expect(showsInboxViewSwitch({ hrHeader: false, campaignOnly: true })).toBe(
      false
    );
  });
});

// The component cannot be mounted here (no DOM): the list must at least
// ask the function above before it draws the switch.
describe('conversation-list.tsx, the view switch', () => {
  const src = readFileSync(
    new URL('../../components/inbox/conversation-list.tsx', import.meta.url),
    'utf8'
  );

  it('draws the switch only where showsInboxViewSwitch says so', () => {
    expect(src.match(/<TeamViewSwitch /g)).toHaveLength(1);
    expect(src).toMatch(
      /showsInboxViewSwitch\(\{ hrHeader: hrHeaderOn, campaignOnly \}\) && \(\s+<TeamViewSwitch screen="inbox" teamView=\{teamView\} \/>/
    );
  });
});
