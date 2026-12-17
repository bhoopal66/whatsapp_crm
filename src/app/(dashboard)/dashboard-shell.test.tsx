import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The shell keeps a bank guest on /chat (migrations 082/083). The
// redirect itself runs in an effect, which server rendering does not
// run; what this pins is the other half — nothing of the screen a guest
// is being moved off renders meanwhile — and that staff, and anyone
// whose role is still loading, are not held back.

const mocks = vi.hoisted(() => ({
  pathname: '/dashboard',
  auth: {
    user: { id: 'u1' } as unknown,
    loading: false,
    profileLoading: false,
    accountRole: 'agent' as string | null,
    sessionStalled: false,
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => mocks.pathname,
}));
vi.mock('@/hooks/use-auth', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => mocks.auth,
}));
vi.mock('@/components/layout/sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/header', () => ({ Header: () => null }));
// The unread mirror opens a realtime channel; the tab title reads it.
vi.mock('@/components/layout/unread-chats-provider', () => ({
  UnreadChatsProvider: ({ children }: { children: React.ReactNode }) =>
    children,
}));
vi.mock('@/components/command/command-bar', () => ({
  CommandBar: () => null,
}));
vi.mock('@/components/layout/mobile-tab-bar', () => ({
  MobileTabBar: () => null,
}));
vi.mock('@/components/layout/tab-title', () => ({ TabTitle: () => null }));
vi.mock('@/components/layout/account-access-alert', () => ({
  AccountAccessAlert: () => null,
}));
vi.mock('@/components/layout/session-reconnecting', () => ({
  SessionReconnecting: () => 'RECONNECTING',
}));
vi.mock('@/components/layout/profile-notice-bar', () => ({
  ProfileNoticeBar: () => 'NOTICE',
}));
vi.mock('@/components/layout/returned-banner', () => ({
  ReturnedBanner: () => 'RETURNED',
}));
vi.mock('@/components/layout/to-submit-banner', () => ({
  ToSubmitBanner: () => 'TO SUBMIT',
}));
vi.mock('@/components/layout/push-prompt', () => ({ PushPrompt: () => null }));
vi.mock('@/components/presence/presence-heartbeat', () => ({
  PresenceHeartbeat: () => null,
}));
// The call layer (migration 089) opens a Supabase client; it is a
// module boundary here like the sidebar and header.
vi.mock('@/components/pbx/call-provider', () => ({
  CallProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/pbx/incoming-call-card', () => ({
  IncomingCallCard: () => null,
}));
vi.mock('@/components/meetings/meeting-invite-card', () => ({
  MeetingInviteCard: () => null,
}));
vi.mock('@/components/reminders/reminder-alarm', () => ({
  ReminderAlarm: () => null,
}));
vi.mock('@/components/pbx/in-call-panel', () => ({ InCallPanel: () => null }));
vi.mock('@/components/pbx/softphone-mount', () => ({
  SoftphoneMount: () => null,
}));
vi.mock('@/components/context-menu/app-context-menu', () => ({
  AppContextMenu: () => null,
}));
// The bell's provider opens a Supabase client and a realtime channel,
// a module boundary like the call layer.
vi.mock('@/components/notifications/notifications-provider', () => ({
  NotificationsProvider: ({ children }: { children: React.ReactNode }) =>
    children,
}));

// Reads search params, which this mock of next/navigation has none of.
vi.mock('@/components/layout/back-nav-tracker', () => ({
  BackNavTracker: () => null,
}));

import { DashboardShell } from './dashboard-shell';

function render(role: string | null, pathname: string, profileLoading = false) {
  mocks.auth.accountRole = role;
  mocks.auth.profileLoading = profileLoading;
  mocks.pathname = pathname;
  return renderToStaticMarkup(
    React.createElement(DashboardShell, null, 'PAGE')
  );
}

describe('DashboardShell guest gating', () => {
  beforeEach(() => {
    mocks.auth.user = { id: 'u1' };
    mocks.auth.loading = false;
  });

  it('renders nothing of another screen for a bank guest', () => {
    expect(render('bank_guest', '/dashboard')).not.toContain('PAGE');
    expect(render('bank_guest', '/inbox')).not.toContain('PAGE');
  });

  it('renders Settings for a bank guest, where they switch workspace', () => {
    expect(render('bank_guest', '/settings')).toContain('PAGE');
  });

  it('renders team chat for a bank guest', () => {
    expect(render('bank_guest', '/chat')).toContain('PAGE');
    expect(render('bank_guest', '/chat/room-1')).toContain('PAGE');
  });

  it('renders every screen for staff', () => {
    expect(render('agent', '/inbox')).toContain('PAGE');
    expect(render('viewer', '/chat')).toContain('PAGE');
  });

  it('does not hold a page back while the role is still loading', () => {
    expect(render(null, '/inbox', true)).toContain('PAGE');
  });
});

describe('DashboardShell without a known session', () => {
  it('says it is reconnecting instead of going blank', () => {
    mocks.auth.user = null;
    mocks.auth.loading = true;
    mocks.auth.sessionStalled = true;
    expect(render(null, '/inbox')).toBe('RECONNECTING');
    mocks.auth.sessionStalled = false;
    expect(render(null, '/inbox')).not.toContain('RECONNECTING');
  });
});

describe('DashboardShell main', () => {
  beforeEach(() => {
    mocks.auth.user = { id: 'u1' };
    mocks.auth.loading = false;
  });

  it('has the workspace notice and the banners about cases above it, on every screen', () => {
    const above = /NOTICERETURNEDTO SUBMIT<main.*PAGE/;
    expect(render('agent', '/inbox')).toMatch(above);
    expect(render('bank_guest', '/chat')).toMatch(above);
  });

  it('is positioned, so hidden text far down a page cannot stretch the document', () => {
    for (const path of ['/reports/call-trial', '/inbox', '/chat']) {
      const main = /<main class="([^"]*)"/.exec(render('agent', path));
      expect(main?.[1].split(' ')).toContain('relative');
    }
  });

  it('is full-bleed in the meeting room and team chat only', () => {
    const fullBleed = 'flex min-h-0 flex-1 flex-col overflow-hidden';
    expect(render('agent', '/meetings/m1/room')).toContain(fullBleed);
    expect(render('agent', '/chat')).toContain(fullBleed);
    expect(render('agent', '/meetings/m1')).toContain('overflow-y-auto');
    expect(render('agent', '/meetings')).not.toContain(fullBleed);
  });
});
