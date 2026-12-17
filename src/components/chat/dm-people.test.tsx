import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';
import type { DmPeers } from '@/hooks/use-dm-peers';

// Both places that offer people to message directly, the New message
// window and the search, list those the workspace's message rules (143)
// allow and nobody else: not while the rules are read, and not when that
// fails. The window fell back to everyone then; the search always did.

const person = (userId: string, fullName: string, role: string) => ({
  userId,
  fullName,
  role,
  avatarUrl: null,
  bankCode: null,
  presenceStatus: null,
  lastSeenAt: null,
  deactivated: false,
  listed: true,
});
vi.mock('./chat-context', () => ({
  useChatWorkspaceContext: () => ({
    sb: {},
    accountId: 'ws',
    userId: 'me',
    channels: [],
    peopleById: new Map(),
    people: [
      person('me', 'Amal Me', 'agent'),
      person('lead', 'Amal Leader', 'team_leader'),
      person('peer', 'Amal Agent', 'agent'),
    ],
  }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/ui/dialog', () => {
  const Box = (p: { children?: ReactNode }) => <div>{p.children}</div>;
  return {
    Dialog: Box,
    DialogContent: Box,
    DialogDescription: Box,
    DialogFooter: Box,
    DialogHeader: Box,
    DialogTitle: Box,
  };
});
let answer: DmPeers;
vi.mock('@/hooks/use-dm-peers', () => ({ useDmPeers: () => answer }));

import { DmPicker } from './dm-picker';
import { SearchResults } from './search-results';

const READY = { loading: false, failed: false, retry: () => {} };
const places = {
  'New message': <DmPicker open onOpenChange={() => {}} />,
  search: <SearchResults query="amal" />,
};
const render = (place: keyof typeof places) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      {places[place]}
    </NextIntlClientProvider>
  ).replaceAll('&#x27;', "'");

describe.each(Object.keys(places) as (keyof typeof places)[])(
  'people offered by %s',
  (place) => {
    beforeEach(() => {
      answer = { ...READY, peers: ['lead'] };
    });

    it('are those the rules allow', () => {
      const html = render(place);
      expect(html).toContain('Amal Leader');
      expect(html).not.toContain('Amal Agent');
      expect(html).not.toContain('Amal Me');
    });

    it.each([
      ['loading', { ...READY, peers: null, loading: true }],
      ['failed', { ...READY, peers: null, failed: true }],
    ])('are nobody while the rules are %s', (_, state) => {
      answer = state;
      const html = render(place);
      expect(html).not.toContain('Amal Leader');
      expect(html).not.toContain('Amal Agent');
    });
  }
);

it('New message says it could not check the rules, and offers a retry', () => {
  answer = { ...READY, peers: null, failed: true };
  const html = render('New message');
  expect(html).toContain(en.Chat.dm.peersFailed);
  expect(html).toContain(en.Chat.retry);
});
