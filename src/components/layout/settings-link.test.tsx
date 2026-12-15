import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Settings was a row at the foot of the sidebar's scrolling list and an
// entry in both profile menus, and people could not find it. It is one
// gear now, in the top bar and on the profile card at the foot of the
// sidebar. The menus are gone too: the name opens the profile, and Sign
// out is an icon on the profile card only.

const state = vi.hoisted(() => ({
  pathname: '/dashboard',
  role: 'agent' as string | null,
  loading: false,
}));

vi.mock('next/link', () => ({
  default: (props: Record<string, unknown>) => {
    const attributes = { ...props };
    delete attributes.prefetch; // Next's own, not an HTML attribute
    return React.createElement('a', attributes);
  },
}));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/hooks/use-theme', () => ({
  useTheme: () => ({ mode: 'light', toggleMode: vi.fn() }),
}));
vi.mock('@/hooks/use-media-query', () => ({ useMediaQuery: () => false }));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({
    profile: state.loading
      ? null
      : {
          full_name: 'Sara',
          email: 'sara@example.invalid',
          account_role: state.role,
        },
    profileLoading: state.loading,
    account: null,
    accountRole: state.loading ? null : state.role,
    signOut: vi.fn(),
    signingOut: false,
    workspaces: [],
    activeWorkspaceId: null,
    switchWorkspace: vi.fn(),
    user: null,
    isBankGuest: !state.loading && state.role === 'bank_guest',
    salesRestricted: false,
    reviewsAllCalls: false,
  }),
}));
vi.mock('@/components/command/command-bar-trigger', () => ({
  CommandBarTrigger: () => null,
}));
vi.mock('@/components/layout/mode-toggle', () => ({
  ModeToggle: (props: { className?: string }) =>
    React.createElement('i', { title: 'mode', className: props.className }),
}));
vi.mock('@/components/layout/my-whatsapp-alert', () => ({
  MyWhatsAppAlert: () => null,
}));
vi.mock('@/components/notifications/notification-bell', () => ({
  NotificationBell: () => null,
}));
vi.mock('@/components/meetings/session/meeting-session-provider', () => ({
  useActiveCall: () => null,
}));
vi.mock('@/components/layout/unread-chats-provider', () => ({
  useSharedUnreadChats: () => ({ inbox: 0, teamInbox: 0 }),
}));
vi.mock('@/hooks/use-cases-overdue', () => ({ useCasesOverdue: () => 0 }));
vi.mock('@/hooks/use-groups-unread', () => ({ useGroupsUnread: () => 0 }));
vi.mock('@/hooks/use-submission-groups-unread', () => ({
  useSubmissionGroupsUnread: () => 0,
}));
vi.mock('@/hooks/use-chat-unread-total', () => ({
  useChatUnreadTotal: () => 0,
}));
vi.mock('@/hooks/use-calls-nav', () => ({
  useCallsNav: () => ({ visible: false }),
}));
vi.mock('@/hooks/use-report-nav', () => ({ useReportNav: () => [] }));
vi.mock('@/hooks/use-brain-nav', () => ({ useBrainNav: () => false }));
vi.mock('@/hooks/use-hr-team-nav', () => ({ useHrTeamNav: () => null }));
vi.mock('@/hooks/use-hr-counts', () => ({ useHrCounts: () => null }));

import { Header } from './header';
import { Sidebar } from './sidebar';

const places = { 'top bar': <Header />, 'profile card': <Sidebar open /> };
type Place = keyof typeof places;
const PLACES = Object.keys(places) as Place[];
const STAFF = ['viewer', 'agent', 'team_leader', 'admin', 'owner'];

function render(
  place: Place,
  { role = 'agent', loading = false, pathname = '/dashboard' } = {}
) {
  Object.assign(state, { role, loading, pathname });
  return renderToStaticMarkup(places[place]);
}

const links = (html: string, href: string) =>
  [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)]
    .map((m) => m[0])
    .filter((a) => a.includes(`href="${href}"`));

/** Every link that opens Settings on its own page (no ?tab=). */
const gears = (html: string) => links(html, '/settings');

const inside = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>(.*?)</${tag}>`, 'gs'))]
    .map((m) => m[1])
    .join('');

describe.each(PLACES)('Settings in the %s', (place) => {
  it.each(STAFF)('is one labelled gear for %s', (role) => {
    const html = render(place, { role });
    expect(gears(html)).toHaveLength(1);
    expect(gears(html)[0]).toContain('aria-label="settings"');
    expect(gears(html)[0]).not.toContain('aria-current');
  });

  it('is there before the role is known', () => {
    expect(gears(render(place, { loading: true }))).toHaveLength(1);
  });

  it('is marked as the current page on Settings', () => {
    const html = render(place, { pathname: '/settings' });
    expect(gears(html)[0]).toContain('aria-current="page"');
  });

  it('is not shown to a bank guest', () => {
    expect(gears(render(place, { role: 'bank_guest' }))).toEqual([]);
  });
});

describe.each(PLACES)('The name in the %s', (place) => {
  it.each(STAFF)('opens the profile in one click for %s', (role) => {
    const html = render(place, { role });
    const [name, ...others] = links(html, '/settings?tab=profile');
    expect(others).toEqual([]);
    expect(name).toContain('Sara');
    expect(name).toContain('openProfile');
    // No menu in between.
    expect(html).not.toContain('aria-haspopup');
  });

  it('opens Workspaces for a bank guest, who has no other section', () => {
    const html = render(place, { role: 'bank_guest' });
    expect(links(html, '/settings?tab=profile')).toEqual([]);
    const [name] = links(html, '/settings?tab=workspaces');
    expect(name).toContain('Sara');
    expect(name).toContain('openWorkspaces');
  });
});

describe('Sign out', () => {
  const buttons = (html: string) =>
    html.match(/<button\b[^>]*aria-label="signOut"/g) ?? [];

  it.each([...STAFF, 'bank_guest'])(
    'is on the profile card and not in the top bar for %s',
    (role) => {
      expect(buttons(render('profile card', { role }))).toHaveLength(1);
      expect(render('top bar', { role })).not.toMatch(/signOut/i);
    }
  );

  it('is there before the role is known', () => {
    expect(buttons(render('profile card', { loading: true }))).toHaveLength(1);
  });
});

// It was in the top bar's menu on a phone: no room for it beside the gear.
it('keeps the dark/light switch on a phone, in the menu drawer', () => {
  const mode = (place: Place) =>
    render(place).match(/<i title="mode" class="([^"]*)"/)?.[1];
  expect(mode('top bar')).toContain('hidden sm:flex');
  expect(mode('profile card')).toContain('sm:hidden');
});

it('is no row of the sidebar list', () => {
  const nav = inside(render('profile card', { role: 'owner' }), 'nav');
  expect(nav).toContain('href="/dashboard"');
  expect(nav).not.toContain('href="/settings');
});
