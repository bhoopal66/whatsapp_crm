'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { trapTabTarget } from '@/lib/layout/focus-trap';
import { LiveDot } from '@/components/meetings/meeting-status-badge';
import { useActiveCall } from '@/components/meetings/session/meeting-session-provider';
import { isInCall } from '@/lib/meetings/session/session';
import { useAuth } from '@/hooks/use-auth';
import { useMediaQuery } from '@/hooks/use-media-query';
import {
  badgeStyleFor,
  bracketText,
  sumGroupBadge,
  teamInboxBadgeCount,
} from '@/components/layout/nav-badges';
import { useSharedUnreadChats } from '@/components/layout/unread-chats-provider';
import { useCasesOverdue } from '@/hooks/use-cases-overdue';
import { useGroupsUnread } from '@/hooks/use-groups-unread';
import { useSubmissionGroupsUnread } from '@/hooks/use-submission-groups-unread';
import { useChatUnreadTotal } from '@/hooks/use-chat-unread-total';
import { useCallsNav } from '@/hooks/use-calls-nav';
import { useReportNav } from '@/hooks/use-report-nav';
import { useBrainNav } from '@/hooks/use-brain-nav';
import { useHrTeamNav } from '@/hooks/use-hr-team-nav';
import { useHrCounts } from '@/hooks/use-hr-counts';
import { hasHrAccess } from '@/lib/hr/access';
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  Crown,
  LogOut,
  Settings,
  Shield,
  Landmark,
  User,
  UserCog,
  UsersRound,
  X,
} from 'lucide-react';
import type { AccountRole } from '@/lib/auth/roles';
import { workspaceHomePath } from '@/lib/auth/my-workspaces';
import { isSwitchableWorkspace } from '@/lib/auth/workspace-archive';
import {
  activeGroupId,
  browserNavStorage,
  isGroupOpen,
  readCollapsed,
  toggleCollapsed,
  writeCollapsed,
} from '@/lib/layout/nav-collapse';
import {
  canUseTeamView,
  isNavRowActive,
  NAV_PREFETCH,
  visibleBottomNavItems,
  visibleNavGroups,
  type NavItem,
} from './nav-items';

// Per-role chip metadata used in the sidebar's account strip + the
// Members tab roster. Keeping this near both consumers in a single
// place avoids drift between the two surfaces — when a designer
// wants to recolour "agent" rows, this is the one diff.
const ROLE_CHIP: Record<
  AccountRole,
  { icon: typeof Crown; labelKey: string; className: string }
> = {
  owner: {
    icon: Crown,
    labelKey: 'roleOwner',
    // Amber: scarce, immutable, "the boss" — gets visual emphasis.
    className: 'border-warning/40 bg-warning-soft text-warning',
  },
  admin: {
    icon: Shield,
    labelKey: 'roleAdmin',
    // Primary-tinted: significant but not as scarce as owner.
    className: 'border-primary/40 bg-primary/10 text-primary',
  },
  team_leader: {
    icon: UsersRound,
    labelKey: 'roleTeamLeader',
    // Sky: clearly a step up from an agent's neutral slate, clearly
    // not the amber reserved for the owner.
    className: 'border-info/40 bg-info-soft text-info',
  },
  agent: {
    icon: UserCog,
    labelKey: 'roleAgent',
    // Neutral slate: the operational default.
    className: 'border-border bg-muted text-foreground',
  },
  viewer: {
    icon: User,
    labelKey: 'roleViewer',
    // Muted slate: read-only role; visually quieter than agent.
    className: 'border-border bg-card text-muted-foreground',
  },
  bank_guest: {
    icon: Landmark,
    labelKey: 'roleBankGuest',
    // Muted like a viewer: an outside guest, not one of the staff.
    className: 'border-border bg-card text-muted-foreground',
  },
};
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface SidebarProps {
  /** Controlled on mobile by the Header's hamburger button. Ignored on lg+. */
  open?: boolean;
  onClose?: () => void;
}

export function Sidebar({ open = false, onClose }: SidebarProps) {
  const t = useTranslations('Sidebar');
  const tMeetings = useTranslations('Meetings');
  const activeCall = useActiveCall();
  const inMeeting = !!activeCall && isInCall(activeCall.call.phase);
  const pathname = usePathname();
  const {
    profile,
    profileLoading,
    account,
    accountRole,
    signOut,
    workspaces,
    activeWorkspaceId,
    switchWorkspace,
    user,
    isBankGuest,
    salesRestricted,
    reviewsAllCalls,
  } = useAuth();
  // The shell's one unread mirror (UnreadChatsProvider), shared with
  // the tab title.
  const unreadChats = useSharedUnreadChats();
  const casesOverdue = useCasesOverdue();
  const groupsUnread = useGroupsUnread();
  const submissionGroupsUnread = useSubmissionGroupsUnread();
  // Only what this role may open; null while the profile loads, so the
  // gated rows fail closed (see visibleNavGroups).
  const callsNav = useCallsNav();
  const brainOn = useBrainNav();
  const hrRoles = useHrTeamNav();
  // Per-person reports the owner granted (migration 255).
  const reportKeys = useReportNav();
  // The HR group's open counts; polled only for someone with an HR role
  // (an owner/admin's hr_my_roles() says admin).
  const hrCounts = useHrCounts(!!hrRoles && hasHrAccess(hrRoles));
  const navGroups = visibleNavGroups(profileLoading ? null : accountRole, {
    pbx: callsNav.visible,
    brain: brainOn,
    salesRestricted,
    callReviewer: reviewsAllCalls,
    hrRoles,
    reportKeys,
  });
  // Prefix for the group headings' ids, which label their lists.
  const groupIdPrefix = useId();

  // Folded groups, remembered per user in localStorage. Read after
  // mount (never during render, so the server and first client paint
  // agree) and every access is guarded: with no storage everything is
  // simply open. The group holding the current page is always open.
  const userId = user?.id ?? null;
  const [collapsed, setCollapsed] = useState<string[]>([]);
  useEffect(() => {
    setCollapsed(readCollapsed(browserNavStorage(), userId));
  }, [userId]);
  const activeId = activeGroupId(navGroups, (href) =>
    navGroups.some((g) =>
      g.items.some((i) => i.href === href && isNavRowActive(i, pathname))
    )
  );
  function toggleGroup(groupId: string) {
    const next = toggleCollapsed(collapsed, groupId);
    setCollapsed(next);
    writeCollapsed(browserNavStorage(), userId, next);
  }

  // Workspace switcher: only for someone in more than one workspace.
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  async function chooseWorkspace(accountId: string) {
    if (switchingTo || accountId === activeWorkspaceId) return;
    setSwitchingTo(accountId);
    try {
      // switchWorkspace clears the client caches and reloads into the
      // chosen workspace, so state is never reset on success.
      await switchWorkspace(accountId);
    } catch (err) {
      setSwitchingTo(null);
      toast.error(
        t('workspaceSwitchFailed', {
          reason: err instanceof Error ? err.message : String(err),
        })
      );
    }
  }

  const chatUnread = useChatUnreadTotal();
  // Only surface the account-name strip when it actually carries
  // information. A solo user's personal account is named after them
  // (the 017 signup trigger seeds it from `full_name`), so showing it
  // here would just duplicate the user name in the footer below. Once
  // the account is renamed or the user joins a shared account, the
  // name diverges and the strip becomes meaningful — that's the signal
  // we gate on. Wait for the profile fetch to settle first, otherwise
  // the strip flashes in once the row resolves (a layout jump).
  // Someone in several workspaces always gets it: this is where the
  // active one is named (switching lives in Settings → Workspaces).
  const showAccountStrip =
    !profileLoading &&
    !!account?.name &&
    (workspaces.length > 1 || account.name !== profile?.full_name);

  // Close the drawer when route changes — users opened it to navigate,
  // so once they pick a destination the drawer should get out of the way.
  useEffect(() => {
    onClose?.();
    // Only pathname drives this — onClose identity doesn't need to re-run it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // The open drawer behaves as a dialog: focus moves in, Tab wraps
  // inside it, Escape closes it, and focus goes back to whatever opened
  // it (the top bar's menu button or the bottom bar's More). Body scroll
  // is locked. No-ops on desktop because the sidebar isn't a drawer there.
  const asideRef = useRef<HTMLElement>(null);
  // Closed on a phone the drawer is only slid off screen, so its links
  // would stay in the tab order and the screen reader's reading order.
  // `inert` removes both. The server render (and the first paint) counts
  // as a desktop, where the sidebar is always on screen: an inert first
  // paint would leave a desktop sidebar unclickable until hydration (the
  // 700 ms tunnel). A phone's closed drawer turns inert once hydrated.
  const isPhone = useMediaQuery('(max-width: 1023px)');
  const drawerHidden = !open && isPhone;
  useEffect(() => {
    if (!open) return;
    const aside = asideRef.current;
    const opener = document.activeElement as HTMLElement | null;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusables = () =>
      Array.from(
        aside?.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
        ) ?? []
      ).filter((el) => el.offsetParent !== null);
    // Only on a phone, where the aside is the drawer.
    const isDrawer = !window.matchMedia('(min-width: 1024px)').matches;
    if (isDrawer) focusables()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose?.();
        return;
      }
      if (e.key !== 'Tab' || !isDrawer) return;
      const els = focusables();
      const target = trapTabTarget(
        els.length,
        els.indexOf(document.activeElement as HTMLElement),
        e.shiftKey
      );
      if (target !== null) {
        e.preventDefault();
        els[target]?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
      if (isDrawer && opener?.isConnected) opener.focus();
    };
  }, [open, onClose]);

  const PRIMARY_BADGE = 'bg-primary text-primary-foreground';
  // Amber for what is past due or missed, set apart from plain unread.
  const DUE_BADGE = 'bg-amber-400 text-amber-950';

  function navBadgeFor(
    href: string
  ): { count: number; label: string; className: string } | null {
    switch (href) {
      case '/inbox':
        return {
          count: unreadChats.inbox,
          label: t('unreadConversations', { count: unreadChats.inbox }),
          className: PRIMARY_BADGE,
        };
      // The one HR row: open chats across the three HR inboxes
      // (hr_counts), not unread; each tab shows its own figure.
      case '/hr': {
        if (!hrCounts) return null;
        const count =
          hrCounts.recruiter.all + hrCounts.dept.all + hrCounts.unsorted;
        return {
          count,
          label: t('openHrChats', { count }),
          className: PRIMARY_BADGE,
        };
      }
      case '/chat':
        return {
          count: chatUnread,
          label: t('unreadChat', { count: chatUnread }),
          className: PRIMARY_BADGE,
        };
      case '/calls':
        // Open missed-call tasks assigned to them, as the chat sidebar shows.
        return {
          count: callsNav.missed,
          label: t('missedCalls', { count: callsNav.missed }),
          className: DUE_BADGE,
        };
      case '/groups':
        return {
          count: groupsUnread,
          label: t('unreadGroups', { count: groupsUnread }),
          className: PRIMARY_BADGE,
        };
      case '/submission-groups':
        return {
          count: submissionGroupsUnread,
          label: t('unreadSubmissionGroups', {
            count: submissionGroupsUnread,
          }),
          className: PRIMARY_BADGE,
        };
      case '/cases':
        return {
          count: casesOverdue,
          label: t('overdueCases', { count: casesOverdue }),
          className: DUE_BADGE,
        };
      default:
        return null;
    }
  }

  // The team's unread, for people who have the My chats / Team switch.
  const teamInboxUnread = teamInboxBadgeCount(
    canUseTeamView('inbox', profileLoading ? null : accountRole, {
      salesRestricted,
    }),
    unreadChats.team,
    unreadChats.inbox
  );

  function renderNavItem(item: NavItem) {
    const isActive = isNavRowActive(item, pathname);

    // What waits behind the row, as a number: a dot said only
    // "something", not how much.
    const badge = navBadgeFor(item.href);
    // The WhatsApp group rows write it in brackets after the label.
    const brackets =
      badge && badgeStyleFor(item.href) === 'brackets'
        ? bracketText(badge.count)
        : null;
    return (
      <li key={item.href}>
        <Link
          href={item.href}
          prefetch={NAV_PREFETCH}
          aria-current={isActive ? 'page' : undefined}
          className={cn(
            // Taller on mobile so fingers can hit the row reliably (≥44px);
            // 32px on desktop, to make room for the group headings.
            'flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors lg:py-1.5',
            isActive
              ? 'bg-card text-primary font-semibold shadow-xs'
              : 'text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
          )}
        >
          <item.icon className="h-4 w-4" />
          <span className="flex-1">
            {t(item.labelKey)}
            {brackets && badge && (
              <span
                aria-label={badge.label}
                className="ms-1 font-semibold tabular-nums"
              >
                {brackets}
              </span>
            )}
          </span>
          {item.href === '/meetings' && inMeeting && (
            <span role="img" aria-label={tMeetings('inAMeeting')}>
              <LiveDot />
            </span>
          )}
          {item.beta && (
            <span
              aria-label={t('beta')}
              className="border-warning/40 bg-warning-soft text-warning rounded-full border px-1.5 py-0.5 text-xs font-semibold tracking-wider uppercase"
            >
              {t('beta')}
            </span>
          )}
          {badge && badge.count > 0 && badgeStyleFor(item.href) === 'pill' && (
            <span
              aria-label={badge.label}
              className={cn(
                'flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs font-semibold',
                badge.className
              )}
            >
              {badge.count > 99 ? '99+' : badge.count}
            </span>
          )}
          {item.href === '/inbox' && teamInboxUnread > 0 && (
            // Outlined, so it reads as a second figure after the
            // personal one; no new query (the shared mirror).
            <span
              aria-label={t('teamInboxUnread', { count: teamInboxUnread })}
              title={t('teamInboxUnread', { count: teamInboxUnread })}
              className="border-primary text-primary flex h-5 min-w-5 items-center justify-center rounded-full border px-1 text-xs font-semibold"
            >
              {teamInboxUnread > 99 ? '99+' : teamInboxUnread}
            </span>
          )}
        </Link>
      </li>
    );
  }

  return (
    <>
      {/* Backdrop — only exists on mobile and only when open. Clicking
          it closes the drawer. Hidden from lg+ since the sidebar is
          part of the main flex row there. */}
      <button
        type="button"
        aria-label={t('closeMenu')}
        onClick={onClose}
        inert={!open}
        className={cn(
          'bg-background/70 fixed inset-0 z-30 backdrop-blur-sm transition-opacity lg:hidden',
          open
            ? 'pointer-events-auto opacity-100'
            : 'pointer-events-none opacity-0'
        )}
      />

      <aside
        ref={asideRef}
        inert={drawerHidden}
        className={cn(
          // Mobile: fixed drawer that slides in from the start side.
          'border-sidebar-border bg-sidebar fixed inset-y-0 start-0 z-40 flex h-full w-64 flex-row border-e',
          'transition-transform duration-200 ease-out will-change-transform',
          // In Arabic the drawer sits at the right (start-0), so it hides rightwards.
          open
            ? 'translate-x-0'
            : '-translate-x-full max-lg:rtl:translate-x-full',
          // Desktop: static, always visible — reset all the mobile framing.
          'lg:static lg:z-0 lg:w-60 lg:translate-x-0 lg:transition-none'
        )}
        aria-label={t('primaryNav')}
        // Navigation is dark in both modes: users found a light sidebar
        // too bright next to light pages (2026-10-21). In light mode
        // data-nav swaps the near-black for the brand navy (globals.css).
        data-mode="dark"
        data-nav="primary"
      >
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Logo row. On mobile we put a close button here; on desktop the
            close button is hidden since the sidebar is always-visible. */}
          <div className="border-border flex h-14 shrink-0 items-center justify-between gap-2 border-b px-4">
            <Link
              href={workspaceHomePath(accountRole)}
              className="flex items-center gap-2"
            >
              {/* White chip behind the mark: half the logo is navy
                (#1b547f) and reads poorly straight against the
                dark-mode sidebar. */}
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white p-1">
                {/* eslint-disable-next-line @next/next/no-img-element -- the brand mark, served as is */}
                <img
                  src="/brand/taamul-mark.png"
                  alt=""
                  width={24}
                  height={24}
                  className="h-6 w-6"
                />
              </div>
              <span className="text-foreground text-sm font-semibold">
                {t('title')}
              </span>
            </Link>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('closeMenu')}
              className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-9 w-9 items-center justify-center rounded-md lg:hidden"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* Main navigation: headed groups (nav-items.ts), then Settings
            set apart at the foot — below everything while the groups
            fit, after them once the nav scrolls. */}
          {/* The foot fades out (the bottom padding is what fades, so a
            fully scrolled list loses nothing): a row cut off by the account
            footer reads as "more below", not as a clipped item. */}
          <nav
            aria-label={t('navLabel')}
            className="flex flex-1 flex-col overflow-y-auto mask-b-from-[calc(100%-1.5rem)] px-3 pt-4 pb-6"
          >
            <div className="flex flex-col gap-4">
              {navGroups.map((group) => {
                const headingId = `${groupIdPrefix}-${group.id}`;
                const listId = `${groupIdPrefix}-${group.id}-list`;
                // A group with no heading (the home row) has nothing to
                // fold; every other one folds, except the group that
                // holds the current page.
                const open =
                  !group.labelKey || isGroupOpen(group.id, collapsed, activeId);
                const locked = group.id === activeId;
                // Folded rows hide their badges: the heading sums them
                // (personal figures only, not the team badge).
                const foldedTotal = open
                  ? 0
                  : sumGroupBadge(
                      group.items.map((i) => i.href),
                      (href) => navBadgeFor(href)?.count
                    );
                return (
                  <div key={group.id}>
                    {group.labelKey ? (
                      <h2 id={headingId} className="m-0">
                        <button
                          type="button"
                          onClick={() => toggleGroup(group.id)}
                          aria-expanded={open}
                          aria-controls={listId}
                          disabled={locked}
                          title={locked ? t('groupHasCurrentPage') : undefined}
                          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex min-h-8 w-full items-center justify-between gap-2 rounded-md px-3 text-start text-xs font-semibold tracking-[0.09em] uppercase transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:cursor-default disabled:opacity-100"
                        >
                          <span className="flex-1">{t(group.labelKey)}</span>
                          {foldedTotal > 0 && (
                            <span
                              aria-label={t('groupBadgeTotal', {
                                count: foldedTotal,
                              })}
                              className="bg-primary text-primary-foreground flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs font-semibold tracking-normal"
                            >
                              {foldedTotal > 99 ? '99+' : foldedTotal}
                            </span>
                          )}
                          <ChevronDown
                            aria-hidden="true"
                            className={cn(
                              'size-3.5 shrink-0 transition-transform',
                              !open && '-rotate-90 rtl:rotate-90',
                              locked && 'opacity-40'
                            )}
                          />
                        </button>
                      </h2>
                    ) : null}
                    <ul
                      id={listId}
                      hidden={!open}
                      aria-labelledby={group.labelKey ? headingId : undefined}
                      className="mt-0.5 flex flex-col gap-0.5"
                    >
                      {group.items.map(renderNavItem)}
                    </ul>
                  </div>
                );
              })}
            </div>

            <div className="mt-auto pt-4">
              <ul className="border-border flex flex-col gap-0.5 border-t pt-4">
                {visibleBottomNavItems(profileLoading ? null : accountRole).map(
                  renderNavItem
                )}
              </ul>
            </div>
          </nav>

          {/* User section */}
          <div className="border-border shrink-0 border-t p-3">
            {/* Account name display — surfaced only when the account
              name differs from the user's own name (see
              `showAccountStrip`). For a default solo account the two
              match, so we hide it to avoid duplicating the user name
              below; for renamed or shared accounts it tells the user
              which account they're acting in. */}
            {showAccountStrip && account?.name ? (
              <div className="text-muted-foreground mb-2 flex items-center gap-2 px-3 text-xs">
                <UsersRound className="size-3.5 shrink-0" />
                {/* `title=` exposes the full name on hover when it
                  gets truncated (long account names + narrow
                  sidebars). Cheap a11y win. */}
                <span className="truncate" title={account.name}>
                  {account.name}
                </span>
                {accountRole
                  ? // Always render the chip — owners used to be
                    // invisible here, which made them indistinguishable
                    // from admins at a glance. Now everyone sees their
                    // role (with a colour cue) regardless of tier.
                    (() => {
                      const meta = ROLE_CHIP[accountRole];
                      const Icon = meta.icon;
                      return (
                        <span
                          className={`ms-auto inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-xs font-medium tracking-wider uppercase ${meta.className}`}
                        >
                          <Icon className="size-3" />
                          {t(meta.labelKey as string)}
                        </span>
                      );
                    })()
                  : null}
              </div>
            ) : null}
            {workspaces.length > 1 && !profileLoading ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={t('switchWorkspace')}
                  className="border-border text-sidebar-foreground hover:bg-muted/60 data-popup-open:bg-muted/60 focus-visible:ring-ring mb-2 flex min-h-9 w-full items-center gap-2 rounded-lg border px-3 py-1.5 text-start text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
                >
                  <ArrowLeftRight className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">
                    {account?.name ?? t('switchWorkspace')}
                  </span>
                  <ChevronDown className="size-3.5 shrink-0" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  side="top"
                  sideOffset={6}
                  className="bg-popover text-popover-foreground ring-border min-w-56"
                >
                  {workspaces.map((w) => {
                    const current = w.accountId === activeWorkspaceId;
                    const switchable = isSwitchableWorkspace(w);
                    return (
                      <DropdownMenuItem
                        key={w.accountId}
                        disabled={!switchable || !!switchingTo}
                        onClick={() => chooseWorkspace(w.accountId)}
                        className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {w.name}
                        </span>
                        {w.deactivated ? (
                          <span className="text-muted-foreground text-xs">
                            {t('workspaceDeactivated')}
                          </span>
                        ) : null}
                        {switchingTo === w.accountId ? (
                          <span className="text-muted-foreground text-xs">
                            {t('workspaceSwitching')}
                          </span>
                        ) : null}
                        {current ? (
                          <Check
                            aria-label={t('workspaceCurrent')}
                            className="size-4 shrink-0"
                          />
                        ) : null}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger className="hover:bg-muted/60 focus:bg-muted/60 data-popup-open:bg-muted/60 flex w-full items-center gap-3 rounded-lg px-3 py-2 text-start transition-colors focus:outline-none">
                <Avatar className="size-8 shrink-0">
                  {profile?.avatar_url ? (
                    <AvatarImage
                      src={profile.avatar_url}
                      alt={profile.full_name ?? t('defaultAvatar')}
                    />
                  ) : null}
                  <AvatarFallback className="bg-primary/10 text-primary text-sm font-medium">
                    {profile?.full_name?.charAt(0)?.toUpperCase() ??
                      profile?.email?.charAt(0)?.toUpperCase() ??
                      'U'}
                  </AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <p className="text-foreground truncate text-sm font-medium">
                    {profile?.full_name ?? t('defaultUser')}
                  </p>
                  <p className="text-muted-foreground truncate text-xs">
                    {profile?.email ?? ''}
                  </p>
                </div>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                side="top"
                sideOffset={6}
                className="bg-popover text-popover-foreground ring-border min-w-56"
              >
                {/* A guest's Settings is Workspaces alone (the shell keeps
                  them on /chat and /settings): switching lives there. */}
                {isBankGuest ? (
                  <>
                    <DropdownMenuItem
                      render={
                        <Link
                          href="/settings?tab=workspaces"
                          onClick={onClose}
                          className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                        />
                      }
                    >
                      <ArrowLeftRight className="size-4" />
                      {t('menuWorkspaces')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator className="bg-border" />
                  </>
                ) : (
                  <>
                    <DropdownMenuItem
                      render={
                        <Link
                          href="/settings?tab=profile"
                          onClick={onClose}
                          className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                        />
                      }
                    >
                      <User className="size-4" />
                      {t('menuProfile')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      render={
                        <Link
                          href="/settings"
                          onClick={onClose}
                          className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                        />
                      }
                    >
                      <Settings className="size-4" />
                      {t('menuSettings')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator className="bg-border" />
                  </>
                )}
                <DropdownMenuItem
                  onClick={signOut}
                  className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                >
                  <LogOut className="size-4 rtl:rotate-180" />
                  {t('menuSignOut')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </aside>
    </>
  );
}
