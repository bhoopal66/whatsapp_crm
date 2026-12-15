import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';

// On a phone the sidebar and the page are two screens, one of them always
// hidden. /chat?search= counted as the sidebar's, so a search on a phone
// showed nothing at all: its results were there, in the hidden half.

let address = '/chat';
const url = () => new URL(address, 'https://crm.test');
vi.mock('next/navigation', () => ({
  usePathname: () => url().pathname,
  useSearchParams: () => url().searchParams,
  useParams: () => {
    const [, , first, second] = url().pathname.split('/');
    if (first === 'rooms') return second ? { roomId: second } : {};
    return first && first !== 'saved' ? { channelId: first } : {};
  },
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountRole: 'agent', workspaces: [] }),
}));
vi.mock('@/hooks/use-chat-permissions', () => ({
  useChatPermissions: () => ({ permissions: { can: {} } }),
}));
vi.mock('@/hooks/use-deal-rooms', () => ({
  useDealRooms: () => ({ rooms: [] }),
}));
vi.mock('@/hooks/use-dm-peers', () => ({
  useDmPeers: () => ({ peers: [], loading: false, failed: false }),
}));
vi.mock('@/lib/chat/new-channel', () => ({
  allowedChannelKinds: () => [],
  dealRoomOption: () => 'hidden',
}));
vi.mock('./chat-context', () => ({
  ChatWorkspaceProvider: (p: { children: React.ReactNode }) => p.children,
  useChatWorkspaceContext: () => ({
    sb: {},
    accountId: 'ws',
    userId: 'me',
    channels: [],
    people: [],
    peopleById: new Map(),
  }),
}));
const { sidebar, nothing } = vi.hoisted(() => ({
  sidebar: (p: { className?: string }) => <aside className={p.className} />,
  nothing: () => null,
}));
vi.mock('./chat-sidebar', () => ({ ChatSidebar: sidebar }));
vi.mock('@/components/deal-rooms/rooms-sidebar', () => ({
  DealRoomsSidebar: sidebar,
}));
vi.mock('@/components/deal-rooms/create-dialog', () => ({
  CreateDealRoomDialog: nothing,
}));
vi.mock('./dm-picker', () => ({ DmPicker: nothing }));
vi.mock('./new-channel-dialog', () => ({ NewChannelDialog: nothing }));

import ChatPage from '@/app/(dashboard)/chat/page';

import { ChatLayout } from './chat-layout';

/** The html at `at`, and which of the two screens a phone shows there. */
function open(at: string) {
  address = at;
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ChatLayout>
        <ChatPage />
      </ChatLayout>
    </NextIntlClientProvider>
  );
  const shown = (pane: RegExp) =>
    !pane.exec(html)![1].split(' ').includes('hidden');
  return {
    html,
    sidebar: shown(/<aside class="([^"]*)"/),
    page: shown(/<\/aside><div class="([^"]*)"/),
  };
}

describe('team chat on a phone', () => {
  it.each([
    ['/chat', 'sidebar'],
    ['/chat?search=', 'sidebar'],
    ['/chat?search=%20', 'sidebar'],
    ['/chat/rooms', 'sidebar'],
    ['/chat/rooms?search=amal', 'sidebar'],
    ['/chat?search=amal', 'page'],
    ['/chat/saved', 'page'],
    ['/chat/c1', 'page'],
    ['/chat/rooms/r1', 'page'],
  ])('%s shows the %s and not the other', (at, screen) => {
    const { sidebar, page } = open(at);
    expect({ sidebar, page }).toEqual({
      sidebar: screen === 'sidebar',
      page: screen === 'page',
    });
  });

  it('a search shows its results, with the way back to the search box', () => {
    const { html } = open('/chat?search=amal');
    expect(html).toContain('Results for “amal”');
    expect(html).toMatch(
      new RegExp(
        `<a [^>]*aria-label="${en.Chat.channel.back}"[^>]*href="/chat"|<a [^>]*href="/chat"[^>]*aria-label="${en.Chat.channel.back}"`
      )
    );
    expect(open('/chat?search=%20').html).not.toContain('Results for');
  });
});
