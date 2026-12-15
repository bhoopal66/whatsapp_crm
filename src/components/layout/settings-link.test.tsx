import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Settings was a row at the foot of the sidebar's scrolling list and an
// entry in both profile menus, and people could not find it. It is one
// gear now, in the top bar and on the profile card at the foot of the
// sidebar, one click from Settings; the menus keep Profile and Sign out.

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
    workspaces: [],
    activeWorkspaceId: null,
    switchWorkspace: vi.fn(),
    user: null,
    isBankGuest: !state.loading && state.role === 'bank_guest',
    salesRestricted: false,
    reviewsAllCalls: false,
  }),
}));
// The menus render in a portal once opened: here their content is inline,
// inside a marked box.
vi.mock('@/components/ui/dropdown-menu', () => {
  const Plain = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return {
    DropdownMenu: Plain,
    DropdownMenuTrigger: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('button', { type: 'button' }, children),
    DropdownMenuContent: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('menu', null, children),
    DropdownMenuItem: ({
      children,
      render,
    }: {
      children?: React.ReactNode;
      render?: React.ReactElement;
    }) =>
      render
        ? React.cloneElement(render, {}, children)
        : React.createElement('button', { type: 'button' }, children),
    DropdownMenuSeparator: () => null,
    DropdownMenuLabel: Plain,
    DropdownMenuGroup: Plain,
  };
});
vi.mock('@/components/command/command-bar-trigger', () => ({
  CommandBarTrigger: () => null,
}));
vi.mock('@/components/layout/mode-toggle', () => ({ ModeToggle: () => null }));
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

function render(
  place: Place,
  { role = 'agent', loading = false, pathname = '/dashboard' } = {}
) {
  Object.assign(state, { role, loading, pathname });
  return renderToStaticMarkup(places[place]);
}

/** Every <a> that opens Settings on its own page (no ?tab=). */
const gears = (html: string) =>
  [...html.matchAll(/<a\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((a) => a.includes('href="/settings"'));

const inside = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>(.*?)</${tag}>`, 'gs'))]
    .map((m) => m[1])
    .join('');

describe.each(PLACES)('Settings in the %s', (place) => {
  it.each(['viewer', 'agent', 'team_leader', 'admin', 'owner'])(
    'is one labelled gear for %s',
    (role) => {
      const html = render(place, { role });
      expect(gears(html)).toHaveLength(1);
      expect(gears(html)[0]).toContain('aria-label="settings"');
      expect(gears(html)[0]).not.toContain('aria-current');
    }
  );

  it('is there before the role is known', () => {
    expect(gears(render(place, { loading: true }))).toHaveLength(1);
  });

  it('is marked as the current page on Settings', () => {
    const html = render(place, { pathname: '/settings' });
    expect(gears(html)[0]).toContain('aria-current="page"');
  });

  it('is not in the profile menu, which keeps Profile and Sign out', () => {
    const menu = inside(render(place), 'menu');
    expect(gears(menu)).toEqual([]);
    expect(menu).toContain('href="/settings?tab=profile"');
    expect(menu).toContain('menuProfile');
    expect(menu).toContain('menuSignOut');
  });

  it('is not shown to a bank guest, who gets Workspaces in the menu', () => {
    const html = render(place, { role: 'bank_guest' });
    expect(gears(html)).toEqual([]);
    const menu = inside(html, 'menu');
    expect(menu).toContain('href="/settings?tab=workspaces"');
    expect(menu).toContain('menuWorkspaces');
    expect(menu).not.toContain('menuProfile');
  });
});

it('is no row of the sidebar list', () => {
  const nav = inside(render('profile card', { role: 'owner' }), 'nav');
  expect(nav).toContain('href="/dashboard"');
  expect(nav).not.toContain('href="/settings');
});
