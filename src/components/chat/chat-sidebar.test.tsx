import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';
import type { ChannelKind, ChannelWithMembership } from '@/lib/chat';
import type { RoomSummary } from '@/lib/deal-rooms/reads';
import { writeCollapsed } from '@/lib/layout/nav-collapse';

// Staff see announcement channels, private channels and direct messages in
// team chat's list, and nothing else (the product owner, 2026-12-22): the
// WhatsApp inbox, the calls and the deal rooms were in it too. A bank
// guest, who has no other screen, keeps their deal rooms.

const channel = (
  id: string,
  kind: ChannelKind,
  over: Partial<ChannelWithMembership> = {}
) =>
  ({
    id,
    kind,
    name: kind === 'dm' ? null : id,
    archivedAt: null,
    dmMemberIds: [],
    membership: { muted: false },
    ...over,
  }) as unknown as ChannelWithMembership;

const h = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  ws: {} as Record<string, unknown>,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/chat',
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => h.auth }));
vi.mock('@/components/context-menu/registry', () => ({
  useContextMenuItems: () => {},
}));
vi.mock('./chat-context', () => ({ useChatWorkspaceContext: () => h.ws }));
vi.mock('./saved-items', () => ({ useSavedCount: () => 2 }));

import { ChatSidebar, type ChatSidebarProps } from './chat-sidebar';

const ROOM = { id: 'r1', subject: 'Falcon loan', participants: [] };
const show = (props: Partial<ChatSidebarProps> = {}) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ChatSidebar
        activeChannelId={null}
        rooms={[ROOM as unknown as RoomSummary]}
        {...props}
      />
    </NextIntlClientProvider>
  );
/** The sections' headings, in order. */
const headings = (html: string) =>
  [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map((m) =>
    m[1]
      .replace(/<svg[\s\S]*?<\/svg>/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );

beforeEach(() => {
  h.auth = {
    account: null,
    workspaces: [{ accountId: 'ws', name: 'Acme' }],
    activeWorkspaceId: 'ws',
    isBankGuest: false,
  };
  h.ws = {
    sb: {},
    accountId: 'ws',
    userId: 'me',
    channels: [
      channel('company-news', 'team', { membership: null }),
      channel('it-desk', 'private'),
      channel('desk-two', 'private'),
      channel('d1', 'dm', { dmMemberIds: ['me', 'ann'] }),
      channel('d2', 'dm', { dmMemberIds: ['me', 'ann', 'bob'] }),
      channel('room-notes', 'deal_room'),
    ],
    channelsFailed: false,
    unread: [{ channelId: 'it-desk', unread: 3, mentions: 0, muted: false }],
    peopleById: new Map([
      ['ann', { fullName: 'Ann Lee' }],
      ['bob', { fullName: 'Bob Roy' }],
    ]),
    phonePresence: {},
    unknownName: 'Colleague',
  };
});

describe("staff's list", () => {
  it('has three sections and nothing of the inbox, the calls or the deal rooms', () => {
    const html = show();
    expect(headings(html)).toEqual([
      'Announcement channels 1',
      'Private channels 2',
      'Direct messages 2',
    ]);
    expect(html).toContain('aria-label="3 unread messages"');
    for (const row of ['company-news', 'it-desk', 'Ann Lee, Bob Roy'])
      expect(html).toContain(row);
    for (const gone of ['Falcon loan', 'room-notes', 'WhatsApp'])
      expect(html).not.toContain(gone);
    const links = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(links.filter((l) => !l.startsWith('/chat/'))).toEqual([]);
    expect(links).toContain('/chat/saved');
  });

  it('keeps an empty section in its place, saying so', () => {
    h.ws.channels = [];
    const html = show();
    expect(headings(html)).toEqual([
      'Announcement channels 0',
      'Private channels 0',
      'Direct messages 0',
    ]);
    for (const text of ['noChannels', 'noPrivate', 'noDms'] as const)
      expect(html).toContain(en.Chat.sections[text]);
  });

  it('gives each section its own "+", only where one can be made', () => {
    const add = (html: string) =>
      [en.Chat.sections.newTeam, en.Chat.sections.newPrivate, en.Chat.dm.new]
        // Each names its button.
        .filter((label) => html.includes(`aria-label="${label}"`));
    expect(add(show())).toEqual([]);
    const nothing = () => {};
    expect(add(show({ onNewChannel: { private: nothing } }))).toEqual([
      'New private channel',
    ]);
    expect(
      add(
        show({
          onNewChannel: { team: nothing, private: nothing },
          onNewDm: nothing,
        })
      )
    ).toEqual([
      'New announcement channel',
      'New private channel',
      'New message',
    ]);
  });

  it('a list that did not load says so, not that there are no channels', () => {
    Object.assign(h.ws, { channels: [], channelsFailed: true });
    const html = show();
    expect(html).toContain('role="alert"');
    expect(html).not.toContain(en.Chat.sections.noChannels);
  });

  it('says nothing is there only once it knows', () => {
    h.ws.channels = null;
    const html = show();
    expect(headings(html)).toEqual([
      'Announcement channels',
      'Private channels',
      'Direct messages',
    ]);
    expect(html).not.toContain(en.Chat.sections.noDms);
  });
});

describe('a folded section', () => {
  const fold = (...ids: string[]) => {
    const saved = new Map<string, string>();
    const localStorage = {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
    };
    writeCollapsed(localStorage, 'me', ids, 'chat');
    vi.stubGlobal('window', { localStorage });
  };
  afterEach(() => vi.unstubAllGlobals());

  it('keeps its heading, with what is unread in it, and the channel on screen', () => {
    fold('private');
    const html = show();
    expect(headings(html)).toEqual([
      'Announcement channels 1',
      'Private channels 2 3',
      'Direct messages 2',
    ]);
    expect(html).toContain('company-news');
    expect(html).not.toContain('it-desk');
    const open = show({ activeChannelId: 'desk-two' });
    expect(open).toContain('desk-two');
    expect(open).not.toContain('it-desk');
  });

  it("is each person's own", () => {
    fold('private');
    h.ws.userId = 'somebody-else';
    expect(show()).toContain('it-desk');
  });
});

it("a bank guest's list is their private channels and their deal rooms", () => {
  h.auth.isBankGuest = true;
  h.ws.channels = [channel('bank-desk', 'private')];
  const html = show();
  expect(headings(html)).toEqual([
    'Private channels 1',
    `${en.Chat.sections.dealRooms} 1`,
  ]);
  expect(html).toContain('Falcon loan');
  // In nothing yet, they are told so rather than shown an empty screen.
  h.ws.channels = [];
  expect(show({ rooms: [] })).toContain(en.Chat.sections.noPrivate);
  h.ws.channels = null;
  expect(headings(show({ rooms: null }))).toEqual(['Private channels']);
  // The rooms are read apart: they are there when the channels are not.
  Object.assign(h.ws, { channels: [], channelsFailed: true });
  const failed = show();
  expect(failed).toContain('role="alert"');
  expect(failed).toContain('Falcon loan');
});
