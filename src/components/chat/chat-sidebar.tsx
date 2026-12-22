'use client';

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  Archive,
  Bell,
  BellOff,
  Bookmark,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Handshake,
  Hash,
  Lock,
  Megaphone,
  MessagesSquare,
  Plus,
  Search,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';

import {
  useContextMenuItems,
  type ContextMenuEntry,
} from '@/components/context-menu/registry';
import { RoomItem } from '@/components/deal-rooms/rooms-sidebar';
import { prefetchChannelTimeline } from '@/hooks/use-channel-timeline';
import { useAuth } from '@/hooks/use-auth';
import { markRead, setMuted } from '@/lib/chat';
import type { NewChannelType } from '@/lib/chat/new-channel';
import { isSavedPath, SAVED_PATH } from '@/lib/chat/saved';
import {
  isNavSettled,
  optimisticActiveId,
  type PendingChannelNav,
} from '@/lib/chat/sidebar-nav';
import {
  avatarTint,
  chatErrorKey,
  combinedPresence,
  dmOthers,
  initialOf,
  muteAction,
  presenceDot,
  sidebarRowEmphasis,
  sidebarSections,
  totalUnread,
  type RowEmphasis,
  type SidebarChannelRow,
} from '@/lib/chat/view';
import type { RoomSummary } from '@/lib/deal-rooms/reads';
import {
  browserNavStorage,
  readCollapsed,
  toggleCollapsed,
  writeCollapsed,
} from '@/lib/layout/nav-collapse';
import { PERSON_PRESENCE_KEY } from '@/lib/person-presence';
import { cn } from '@/lib/utils';

import { useChatWorkspaceContext } from './chat-context';
import { LoadFailed } from './load-failed';
import { PresenceDot } from './presence-dot';
import { useSavedCount } from './saved-items';

/** A hover this long warms the route and the timeline (not a pass-over). */
const HOVER_PREFETCH_MS = 100;
const FOCUS_RING =
  'focus-visible:ring-sidebar-ring focus-visible:ring-2 focus-visible:outline-none';
const ROW = cn(
  'text-sidebar-foreground/85 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors',
  FOCUS_RING
);
const CARD = 'bg-card overflow-hidden rounded-xl border shadow-xs';

type SectionId = 'team' | 'private' | 'dealRooms' | 'dms';

/** Each section's own icon and colour, so they are told apart at a glance. */
const SECTION_LOOK: Record<SectionId, { icon: LucideIcon; tile: string }> = {
  team: { icon: Megaphone, tile: 'bg-primary-soft text-primary' },
  private: { icon: Lock, tile: 'bg-warning-soft text-warning' },
  dealRooms: { icon: Handshake, tile: 'bg-info-soft text-info' },
  dms: { icon: MessagesSquare, tile: 'bg-success-soft text-success' },
};

export interface ChatSidebarProps {
  activeChannelId: string | null;
  /** A bank guest's deal rooms (null while loading); staff see none here. */
  rooms?: RoomSummary[] | null;
  /** Opens the New channel dialog on that type; no "+" without it. */
  onNewChannel?: Partial<Record<NewChannelType, () => void>>;
  /** Opens the DM picker; no "+" by Direct messages without it. */
  onNewDm?: () => void;
  className?: string;
}

/** A list item whose right-click menu leads with `getItems`. */
function MenuRow({
  getItems,
  children,
}: {
  getItems: () => ContextMenuEntry[];
  children: ReactNode;
}) {
  const ref = useRef<HTMLLIElement>(null);
  useContextMenuItems(ref, getItems);
  return <li ref={ref}>{children}</li>;
}

/** The mentions pill, else the unread count: a row's, or a folded section's. */
function CountBadge({ badge, dimmed }: Pick<RowEmphasis, 'badge' | 'dimmed'>) {
  const t = useTranslations('Chat');
  if (!badge) return null;
  if (badge.kind === 'mentions')
    return (
      <span
        className="bg-primary text-primary-foreground min-w-5 shrink-0 rounded-full px-1.5 text-center text-xs font-bold tabular-nums"
        aria-label={t('mentions', { count: badge.count })}
      >
        {badge.count}
      </span>
    );
  return (
    <span
      aria-label={t('unreadCount', { count: badge.count })}
      className={cn(
        'shrink-0 text-xs tabular-nums',
        dimmed
          ? 'text-muted-foreground'
          : 'bg-secondary text-secondary-foreground min-w-5 rounded-full px-1.5 text-center font-semibold'
      )}
    >
      {badge.count}
    </span>
  );
}

/** One block of the list: a heading that folds it, its "+", its rows. */
function Section({
  id,
  title,
  count,
  unread,
  open,
  onToggle,
  add,
  children,
}: {
  id: SectionId;
  title: string;
  count: number | null;
  /** Unread in all of it, shown while it is folded. */
  unread: number;
  open: boolean;
  onToggle: () => void;
  add?: { label: string; onClick: () => void };
  children: ReactNode;
}) {
  const bodyId = useId();
  const { icon: Icon, tile } = SECTION_LOOK[id];
  return (
    <section className={CARD}>
      <div className="flex items-center gap-1 py-1.5 ps-1.5 pe-2">
        <h2 className="min-w-0 flex-1">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            aria-controls={bodyId}
            className={cn(
              'hover:bg-sidebar-accent flex w-full items-center gap-2 rounded-lg px-1.5 py-1 text-start transition-colors',
              FOCUS_RING
            )}
          >
            <span
              className={cn(
                'flex size-7 shrink-0 items-center justify-center rounded-lg',
                tile
              )}
            >
              <Icon className="size-4" aria-hidden />
            </span>
            <span className="text-foreground min-w-0 truncate text-[13px] font-semibold">
              {title}
            </span>
            {count !== null && (
              <span className="text-muted-foreground text-xs tabular-nums">
                {count}
              </span>
            )}
            <span className="ms-auto flex shrink-0 items-center gap-1.5">
              {!open && unread > 0 && (
                <CountBadge
                  badge={{ kind: 'unread', count: unread }}
                  dimmed={false}
                />
              )}
              {open ? (
                <ChevronDown
                  className="text-muted-foreground size-4"
                  aria-hidden
                />
              ) : (
                <ChevronRight
                  className="text-muted-foreground size-4 rtl:rotate-180"
                  aria-hidden
                />
              )}
            </span>
          </button>
        </h2>
        {add && (
          <button
            type="button"
            onClick={add.onClick}
            aria-label={add.label}
            title={add.label}
            className={cn(
              'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground flex size-7 shrink-0 items-center justify-center rounded-lg',
              FOCUS_RING
            )}
          >
            <Plus className="size-4" aria-hidden />
          </button>
        )}
      </div>
      <div id={bodyId}>{children}</div>
    </section>
  );
}

/**
 * Team chat's list. Staff see three sections and nothing else (the
 * product owner's call, 2026-12-22): announcement channels, private
 * channels, direct messages; the WhatsApp inbox and calls have their own
 * screens in the main menu. A bank guest, whose whole app this is, sees
 * their private channels and their deal rooms.
 */
export function ChatSidebar({
  activeChannelId,
  rooms = null,
  onNewChannel,
  onNewDm,
  className,
}: ChatSidebarProps) {
  const t = useTranslations('Chat');
  const tp = useTranslations('Presence');
  const tMenu = useTranslations('ContextMenu');
  const router = useRouter();
  // The clicked row is the open one until the route lands.
  const [pendingNav, setPendingNav] = useState<PendingChannelNav | null>(null);
  if (isNavSettled(pendingNav, activeChannelId)) setPendingNav(null);
  const activeId = optimisticActiveId(pendingNav, activeChannelId);
  const savedActive = isSavedPath(usePathname()) && !pendingNav;
  const savedCount = useSavedCount();
  const { account, workspaces, activeWorkspaceId, isBankGuest } = useAuth();
  const ws = useChatWorkspaceContext();
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (hoverTimer.current) clearTimeout(hoverTimer.current);
    },
    []
  );
  const cancelWarm = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  };
  const warm = (channelId: string) => {
    cancelWarm();
    router.prefetch(`/chat/${channelId}`);
    prefetchChannelTimeline(ws.sb, ws.accountId, ws.userId, channelId);
  };
  const warmSoon = (channelId: string) => {
    cancelWarm();
    hoverTimer.current = setTimeout(() => warm(channelId), HOVER_PREFETCH_MS);
  };
  const [q, setQ] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  // Folded sections, remembered per person as the main menu's groups are.
  // Read once the person is known, which the server and the first paint
  // never are, so those two agree.
  const [folds, setFolds] = useState<{ user: string | null; ids: string[] }>({
    user: null,
    ids: [],
  });
  if (folds.user !== ws.userId)
    setFolds({
      user: ws.userId,
      ids: readCollapsed(browserNavStorage(), ws.userId, 'chat'),
    });
  const folded = folds.ids;
  const toggleFold = (id: SectionId) => {
    const ids = toggleCollapsed(folded, id);
    setFolds({ user: ws.userId, ids });
    writeCollapsed(browserNavStorage(), ws.userId, ids, 'chat');
  };
  // Presence dots go stale by time alone, so the clock ticks.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const wsName =
    workspaces.find((w) => w.accountId === activeWorkspaceId)?.name ??
    account?.name ??
    '';

  const sections = useMemo(
    () =>
      sidebarSections(
        ws.channels ?? [],
        ws.unread,
        ws.userId ?? '',
        ws.peopleById,
        ws.unknownName
      ),
    [ws.channels, ws.unread, ws.userId, ws.peopleById, ws.unknownName]
  );
  // Collapsed until asked for, or while one of them is open.
  const archivedOpen =
    showArchived || sections.archived.some((r) => r.channel.id === activeId);

  // The same write and feedback as the channel header's settings menu.
  const toggleMute = async (channelId: string, muted: boolean) => {
    try {
      await setMuted(ws.sb, channelId, muted);
      toast.success(t(muted ? 'mute.muted' : 'mute.unmuted'));
      await Promise.all([ws.reloadChannels(), ws.refreshUnread()]);
    } catch (err) {
      toast.error(t(`errors.${chatErrorKey(err)}`));
    }
  };

  /** A DM: the person's tile with their presence, or a group's. */
  const dmIcon = (r: SidebarChannelRow) => {
    const others = dmOthers(r.channel.dmMemberIds, ws.userId ?? '');
    const state = combinedPresence(
      others.map((id) =>
        presenceDot(
          ws.peopleById.get(id.toLowerCase()),
          now,
          ws.phonePresence[id.toLowerCase()]?.state
        )
      )
    );
    return (
      <span className="relative shrink-0">
        <span
          className={cn(
            'flex size-7 items-center justify-center rounded-lg text-xs font-bold',
            others.length > 1
              ? 'bg-muted text-muted-foreground'
              : avatarTint(others[0] ?? ws.userId)
          )}
          aria-hidden
        >
          {others.length > 1 ? <Users className="size-4" /> : initialOf(r.name)}
        </span>
        <PresenceDot
          state={state}
          label={tp(PERSON_PRESENCE_KEY[state])}
          className={cn(
            'ring-card absolute -end-0.5 -bottom-0.5 ring-2',
            // A hollow ring would show the tile through it.
            (state === 'away' || state === 'offline') && 'bg-card'
          )}
        />
      </span>
    );
  };

  const channelRow = (r: SidebarChannelRow) => {
    const active = r.channel.id === activeId;
    const e = sidebarRowEmphasis(r, active);
    const Icon = r.channel.kind === 'private' ? Lock : Hash;
    // Link actions (open, new tab, copy) come from the global menu.
    const menuItems = (): ContextMenuEntry[] => {
      const mute = muteAction(r.channel.membership);
      return [
        ...(r.channel.membership && r.unread > 0
          ? [
              {
                id: 'markRead',
                label: tMenu('chat.markRead'),
                icon: CheckCheck,
                onSelect: () =>
                  void markRead(ws.sb, r.channel.id)
                    .then(ws.refreshUnread)
                    .catch(ws.fail),
              },
            ]
          : []),
        ...(mute
          ? [
              {
                id: 'mute',
                label: t(`mute.${mute}`, { kind: r.channel.kind }),
                icon: mute === 'mute' ? BellOff : Bell,
                onSelect: () => void toggleMute(r.channel.id, mute === 'mute'),
              },
            ]
          : []),
      ];
    };
    return (
      <MenuRow key={r.channel.id} getItems={menuItems}>
        <Link
          href={`/chat/${r.channel.id}`}
          aria-current={active ? 'page' : undefined}
          onPointerEnter={() => warmSoon(r.channel.id)}
          onPointerLeave={cancelWarm}
          onFocus={() => warmSoon(r.channel.id)}
          onBlur={cancelWarm}
          onClick={(ev) => {
            // A new-tab click leaves this tab where it is.
            if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
            if (ev.button !== 0) return;
            // The data fetch runs beside the route's round trip.
            warm(r.channel.id);
            if (r.channel.id === activeChannelId) return;
            setPendingNav({
              channelId: r.channel.id,
              routeAtClick: activeChannelId,
            });
          }}
          className={cn(
            ROW,
            active &&
              'bg-primary-soft text-primary hover:bg-primary-soft hover:text-primary font-semibold',
            e.bold && 'text-foreground font-semibold',
            e.dimmed && 'text-muted-foreground/80'
          )}
        >
          {r.channel.kind === 'dm' ? (
            dmIcon(r)
          ) : (
            <span className="flex size-7 shrink-0 items-center justify-center">
              <Icon className="size-4 opacity-70" aria-hidden />
            </span>
          )}
          <span className="min-w-0 flex-1 truncate">{r.name}</span>
          {r.muted && (
            <span className="shrink-0" title={t('mute.label')}>
              <BellOff className="size-3 opacity-70" aria-hidden />
              <span className="sr-only">{t('mute.label')}</span>
            </span>
          )}
          <CountBadge badge={e.badge} dimmed={e.dimmed} />
        </Link>
      </MenuRow>
    );
  };

  const channelSection = (
    id: Exclude<SectionId, 'dealRooms'>,
    title: string,
    empty: string,
    add?: { label: string; onClick: () => void }
  ) => {
    const list = sections[id];
    const loading = ws.channels === null;
    // A bank guest is only ever in private channels.
    if (isBankGuest && id !== 'private') return null;
    const open = !folded.includes(id);
    // Folded, it still shows the channel on screen.
    const shown = open ? list : list.filter((r) => r.channel.id === activeId);
    return (
      <Section
        id={id}
        title={title}
        count={loading ? null : list.length}
        unread={totalUnread(list)}
        open={open}
        onToggle={() => toggleFold(id)}
        add={add}
      >
        {shown.length > 0 ? (
          <ul className="space-y-0.5 border-t p-1.5">
            {shown.map(channelRow)}
          </ul>
        ) : !open ? null : loading ? (
          <div className="space-y-2.5 border-t px-3 py-3" aria-hidden>
            {[0, 1].map((i) => (
              <div key={i} className="bg-muted h-4 animate-pulse rounded" />
            ))}
          </div>
        ) : (
          <p className="text-muted-foreground border-t px-3 py-3 text-sm">
            {empty}
          </p>
        )}
      </Section>
    );
  };
  const roomsOpen = !folded.includes('dealRooms');

  return (
    <aside
      className={cn(
        'bg-background text-sidebar-foreground border-sidebar-border flex h-full min-h-0 flex-col lg:border-e',
        className
      )}
    >
      <div className="flex items-center gap-2 px-4 pt-4 pb-3">
        <div className="min-w-0 flex-1">
          <p className="text-foreground truncate text-lg leading-tight font-bold">
            {t('title')}
          </p>
          <p className="text-muted-foreground truncate text-xs">{wsName}</p>
        </div>
        <Link
          href={SAVED_PATH}
          aria-current={savedActive ? 'page' : undefined}
          aria-label={t('saved.title')}
          title={t('saved.title')}
          className={cn(
            'bg-card hover:bg-sidebar-accent text-muted-foreground hover:text-sidebar-accent-foreground flex h-9 min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border px-2 transition-colors',
            FOCUS_RING,
            savedActive &&
              'bg-primary-soft text-primary hover:bg-primary-soft hover:text-primary'
          )}
        >
          <Bookmark className="size-4 shrink-0" aria-hidden />
          {savedCount ? (
            <span className="text-xs font-semibold tabular-nums">
              {savedCount}
            </span>
          ) : null}
        </Link>
      </div>
      <form
        className="px-3 pb-3"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          const query = q.trim();
          if (query) router.push(`/chat?search=${encodeURIComponent(query)}`);
        }}
      >
        <label className="border-input bg-card dark:bg-input/30 text-muted-foreground focus-within:border-ring focus-within:ring-ring/30 flex items-center gap-2 rounded-lg border px-2.5 py-2 text-sm focus-within:ring-2">
          <Search className="size-4 shrink-0" aria-hidden />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            enterKeyHint="search"
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent outline-none"
          />
        </label>
      </form>
      <nav
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 pb-4"
        aria-label={t('title')}
      >
        {ws.channelsFailed ? (
          <div className={cn(CARD, 'flex')}>
            <LoadFailed
              message={t('channelsLoadFailed')}
              onRetry={() => void ws.reloadChannels()}
            />
          </div>
        ) : (
          <>
            {channelSection(
              'team',
              t('sections.channels'),
              t('sections.noChannels'),
              onNewChannel?.team && {
                label: t('sections.newTeam'),
                onClick: onNewChannel.team,
              }
            )}
            {channelSection(
              'private',
              t('sections.private'),
              t('sections.noPrivate'),
              onNewChannel?.private && {
                label: t('sections.newPrivate'),
                onClick: onNewChannel.private,
              }
            )}
            {isBankGuest && rooms && rooms.length > 0 && (
              <Section
                id="dealRooms"
                title={t('sections.dealRooms')}
                count={rooms.length}
                unread={0}
                open={roomsOpen}
                onToggle={() => toggleFold('dealRooms')}
              >
                {roomsOpen && (
                  <ul className="space-y-0.5 border-t p-1.5">
                    {rooms.map((r) => (
                      <li key={r.id}>
                        <RoomItem room={r} active={false} />
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            )}
            {channelSection(
              'dms',
              t('sections.dms'),
              t('sections.noDms'),
              onNewDm && { label: t('dm.new'), onClick: onNewDm }
            )}
          </>
        )}
        {sections.archived.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setShowArchived(!archivedOpen)}
              aria-expanded={archivedOpen}
              aria-label={t(
                archivedOpen ? 'settings.hideArchived' : 'settings.showArchived'
              )}
              className={cn(
                'text-muted-foreground hover:text-foreground flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium',
                FOCUS_RING
              )}
            >
              {archivedOpen ? (
                <ChevronDown className="size-3.5" aria-hidden />
              ) : (
                <ChevronRight className="size-3.5 rtl:rotate-180" aria-hidden />
              )}
              <Archive className="size-3.5" aria-hidden />
              {t('sections.archived', { count: sections.archived.length })}
            </button>
            {archivedOpen && (
              <ul className={cn(CARD, 'mt-1.5 space-y-0.5 p-1.5 opacity-80')}>
                {sections.archived.map(channelRow)}
              </ul>
            )}
          </div>
        )}
      </nav>
    </aside>
  );
}
