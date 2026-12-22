'use client';

import { EmptyState } from '@/components/dashboard/empty-state';
import { ErrorState } from '@/components/dashboard/error-state';
import { LoadingState } from '@/components/dashboard/loading-state';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import {
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  UsersRound,
} from 'lucide-react';
import { toast } from 'sonner';

import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { useAuth } from '@/hooks/use-auth';
import { useFailureWords } from '@/hooks/use-failure-words';
import {
  useAccountNumbers,
  useAllNumberAllocations,
} from '@/hooks/use-whatsapp-numbers';
import { canEditSettings } from '@/lib/auth/roles';
import {
  canCreateGroupsOn,
  canHostGroups,
  canSyncGroups,
} from '@/lib/groups/access';
import { canCreateGroups, canDeleteGroups } from '@/lib/auth/roles';
import { GROUP_DELETED_EVENT, parseDeleteOutcome } from '@/lib/groups/delete';
import {
  isPersonalGroup,
  PERSONAL_READ_ONLY,
  refusalCode,
} from '@/lib/groups/group-page';
import {
  applyGroupFilter,
  avatarToneIndex,
  filterGroups,
  GROUP_LIST_CHIPS,
  GROUP_SECTIONS,
  groupHref,
  groupInitials,
  groupNumbers,
  groupsRead,
  inSection,
  isPartialList,
  keepSubmissionRows,
  parseGroupList,
  parseSyncProblems,
  relativeActivity,
  type GroupListChip,
  type GroupListItem,
  type GroupSection,
  workGroupsOnly,
} from '@/lib/groups/ui';
import { onGroupRead } from '@/lib/groups/mark-read';
import { RequestError } from '@/lib/http/failure';
import { onSubmissionGroupRead } from '@/lib/submission-groups/mark-read';
import { unreadBadgeText } from '@/lib/submission-groups/ui';
import { startCatchUp } from '@/lib/realtime/catch-up';
import { createClient } from '@/lib/supabase/client';
import { usableNumbers } from '@/lib/whatsapp/channel-management';
import { cn } from '@/lib/utils';

import { NotFundedTag } from '@/components/submission-groups/not-funded-tag';
import { CreateGroupDialog } from './create-group-dialog';
import { NewMessagesDot } from './new-messages-dot';
import { browserMediaUrl } from '@/lib/media/own-object';

/** Keeps each subscription's topic unique (see use-presence.ts). */
let topicSeq = 0;

/** The delete route takes at most this many ids per call. */
const DELETE_CHUNK = 100;

/** Realtime bursts (a sync touches every row) collapse into one re-read. */
const REFETCH_DEBOUNCE_MS = 400;

/**
 * Avatar colours for a group with no picture, picked by
 * `avatarToneIndex(id)`. Each hue carries its dark-mode pair.
 */
export const AVATAR_TONES = [
  'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200',
  'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
  'bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200',
  'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200',
  'bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200',
  'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-200',
  'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200',
] as const;

interface Loaded {
  groups: GroupListItem[];
  failed: boolean;
  /** The submission groups could not be read; the rows shown are older. */
  partial?: boolean;
}

/**
 * The list pane of /groups: the account's WhatsApp groups, newest
 * activity first, in two sections (a group with a customer who waits for
 * funding is under "Funded or unfunded"), with search, filters, Sync and
 * New group. Mounted once by `GroupsWorkspace`; `selectedId` marks the
 * open group.
 */
export function GroupsList({ selectedId }: { selectedId: string | null }) {
  const t = useTranslations('Groups');
  const failureWords = useFailureWords();
  const router = useRouter();
  const { user, accountId, accountRole } = useAuth();
  const numbers = useAccountNumbers();
  const allocations = useAllNumberAllocations();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [query, setQuery] = useState('');
  const [section, setSection] = useState<GroupSection>('work');
  const [chip, setChip] = useState<GroupListChip>('all');
  const [channelId, setChannelId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [dialogKey, setDialogKey] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const mounted = useRef(true);
  // Marked read while a re-read was in flight: its answer may be older.
  const reads = useRef(new Set<string>());

  const canCreate = !!accountRole && canCreateGroups(accountRole);
  const canSync = !!accountRole && canSyncGroups(accountRole);
  const canDelete = !!accountRole && canDeleteGroups(accountRole);
  const isAdmin = !!accountRole && canEditSettings(accountRole);
  const hasWhapi = numbers?.some(canHostGroups) ?? null;
  // New group needs a number this person may send from (the wizard's filter).
  const canUseWhapi =
    numbers && allocations
      ? usableNumbers(
          numbers.filter(canCreateGroupsOn),
          allocations,
          user?.id ?? null,
          isAdmin
        ).length > 0
      : null;

  const load = useCallback(async () => {
    reads.current.clear();
    try {
      const res = await fetch('/api/whatsapp/groups', { cache: 'no-store' });
      if (!res.ok) throw new RequestError(res.status, null);
      const json: unknown = await res.json();
      const groups = groupsRead(parseGroupList(json), reads.current);
      const partial = isPartialList(json);
      if (mounted.current)
        setLoaded((prev) => ({
          groups: keepSubmissionRows(prev?.groups ?? [], groups, partial),
          failed: false,
          partial,
        }));
    } catch {
      // Keep what is on screen on a failed refresh; fail only a first load.
      if (mounted.current)
        setLoaded((prev) => prev ?? { groups: [], failed: true });
    }
  }, []);

  // The group screen deleted one: drop it now, not at the next re-read.
  useEffect(() => {
    const drop = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      setLoaded(
        (prev) =>
          prev && { ...prev, groups: prev.groups.filter((g) => g.id !== id) }
      );
    };
    window.addEventListener(GROUP_DELETED_EVENT, drop);
    return () => window.removeEventListener(GROUP_DELETED_EVENT, drop);
  }, []);

  // A group was opened: it is read here too, with no re-read.
  useEffect(() => {
    const onRead = (id: string) => {
      reads.current.add(id);
      const read = new Set([id]);
      setLoaded(
        (prev) => prev && { ...prev, groups: groupsRead(prev.groups, read) }
      );
    };
    const offGroup = onGroupRead(onRead);
    const offSubmission = onSubmissionGroupRead(onRead);
    return () => {
      offGroup();
      offSubmission();
    };
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  // Live: any change to the account's groups (an inbound message bumps
  // last_message_at, a sync or a colleague's edit) re-reads the list,
  // which applies the visibility rules server-side. Focus re-reads too,
  // and so does a gap in realtime; the debounce makes them one read.
  useEffect(() => {
    if (!accountId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void load(), REFETCH_DEBOUNCE_MS);
    };
    const live = startCatchUp(soon);
    const supabase = createClient();
    const channel = supabase
      .channel(`whatsapp-groups:${accountId}:${++topicSeq}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'whatsapp_groups',
          filter: `account_id=eq.${accountId}`,
        },
        soon
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'submission_groups',
          filter: `account_id=eq.${accountId}`,
        },
        soon
      )
      .subscribe(live.onStatus);
    const onFocus = () => soon();
    window.addEventListener('focus', onFocus);
    return () => {
      live.stop();
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
      void supabase.removeChannel(channel);
    };
  }, [accountId, load]);

  const sync = async () => {
    setSyncing(true);
    try {
      const res = await fetch('/api/whatsapp/groups/sync', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(
          t('syncFailed', {
            reason: failureWords(new RequestError(res.status, json)),
          })
        );
        return;
      }
      const n = (v: unknown) => (typeof v === 'number' ? v : 0);
      toast.success(
        t('syncDone', {
          synced: n(json.synced),
          created: n(json.created),
          left: n(json.left),
        })
      );
      const missed = parseSyncProblems(json);
      const warn = (text: string) => toast.warning(text, { duration: 10_000 });
      if (missed.failedNumbers.length > 0) {
        warn(
          t('syncFailedNumbers', { names: missed.failedNumbers.join(', ') })
        );
      }
      if (missed.failedGroups > 0) {
        warn(t('syncFailedGroups', { count: missed.failedGroups }));
      }
      if (missed.incomplete) warn(t('syncIncomplete'));
      if (missed.truncated) warn(t('syncTruncated'));
      void load();
    } catch (err) {
      toast.error(t('syncFailed', { reason: failureWords(err) }));
    } finally {
      setSyncing(false);
    }
  };

  // Deletes from the CRM the left groups the Left filter shows, in
  // chunks the route accepts. Rows also vanish through the realtime
  // re-read; the explicit load covers a dropped socket.
  const deleteLeft = async (ids: string[]) => {
    setDeleteOpen(false);
    setDeleting(true);
    const deleted: string[] = [];
    let refused = 0;
    let failure: string | null = null;
    try {
      for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
        const res = await fetch('/api/whatsapp/groups/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: ids.slice(i, i + DELETE_CHUNK) }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok) {
          failure =
            refusalCode(json) === PERSONAL_READ_ONLY
              ? t(`page.reasons.${PERSONAL_READ_ONLY}`)
              : failureWords(new RequestError(res.status, json));
          break;
        }
        const outcome = parseDeleteOutcome(json);
        deleted.push(...outcome.deleted);
        refused += outcome.refused.length;
        failure ??= outcome.failed[0]?.reason ?? null;
      }
    } catch (err) {
      failure = failureWords(err);
    }
    if (failure) toast.error(t('deleteLeftFailed', { reason: failure }));
    if (refused > 0) toast.error(t('deleteLeftRefused', { count: refused }));
    if (deleted.length > 0 || (!failure && refused === 0)) {
      toast.success(t('deleteLeftDone', { count: deleted.length }));
    }
    if (mounted.current) setDeleting(false);
    void load();
    if (selectedId && deleted.includes(selectedId)) router.push('/groups');
  };

  const retry = () => {
    setLoaded(null);
    void load();
  };

  const openNew = () => {
    setDialogKey((k) => k + 1);
    setDialogOpen(true);
  };

  // The dialog stays open over the new group (it is portalled, and this
  // list stays mounted), so its result summary is still readable.
  const onCreated = (groupId: string | null) => {
    void load();
    if (groupId) router.push(`/groups/${groupId}`);
  };

  // Submission groups have their own page; this one is work groups.
  const all = useMemo(
    () => (loaded ? workGroupsOnly(loaded.groups) : undefined),
    [loaded]
  );
  const numberOptions = useMemo(() => groupNumbers(all ?? []), [all]);
  // A number filter only while there is a choice, and only a number
  // still listed (a refresh may drop the one picked).
  const activeChannelId =
    numberOptions.length > 1 && numberOptions.some((n) => n.id === channelId)
      ? channelId
      : null;
  const matching = useMemo(
    () =>
      applyGroupFilter(filterGroups(all ?? [], query), {
        chip,
        channelId: activeChannelId,
      }),
    [all, query, chip, activeChannelId]
  );
  const shown = useMemo(
    () => inSection(matching, section),
    [matching, section]
  );
  // Follows the search and filters, so a match in there is not missed.
  const waiting = inSection(matching, 'waiting');
  // A group opened from a link or a bell is shown in its section. Once per
  // opened group: the section is the reader's to change after that, and a
  // group that moves while it is open does not pull the list along.
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (followed.current === selectedId) return;
    const open = selectedId ? all?.find((g) => g.id === selectedId) : null;
    if (open === undefined) return; // Not loaded yet.
    followed.current = selectedId;
    if (open) setSection(open.not_funded ? 'waiting' : 'work');
  }, [all, selectedId]);
  const filtering = chip !== 'all' || activeChannelId !== null;
  const leftShown = useMemo(
    () =>
      chip === 'left'
        ? shown
            // A personal group is deleted on the phone (388).
            .filter((g) => g.our_role === 'left' && !isPersonalGroup(g))
            .map((g) => g.id)
        : [],
    [chip, shown]
  );
  const now = new Date();

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <header className="bg-wa-panel-header flex h-14 shrink-0 items-center gap-2 px-4">
        <div className="min-w-0 flex-1">
          {all && !loaded?.failed && (
            <p className="text-wa-text-secondary text-sm">
              {t('listCount', { count: inSection(all, section).length })}
            </p>
          )}
        </div>
        {canSync && hasWhapi && (
          <Button
            variant="ghost"
            size="icon"
            onClick={sync}
            disabled={syncing}
            aria-label={syncing ? t('syncing') : t('sync')}
            title={syncing ? t('syncing') : t('sync')}
            className="text-wa-icon"
          >
            <RefreshCw
              className={cn('size-4', syncing && 'animate-spin')}
              aria-hidden
            />
          </Button>
        )}
        {canCreate && canUseWhapi && (
          <Button
            variant="ghost"
            size="icon"
            onClick={openNew}
            aria-label={t('newGroup')}
            title={t('newGroup')}
            className="text-wa-icon"
          >
            <Plus className="size-5" aria-hidden />
          </Button>
        )}
      </header>

      {(all?.length ?? 0) > 0 && (
        <div className="shrink-0 space-y-2 px-3 pt-3 pb-2">
          <div className="relative">
            <Search
              className="text-wa-icon pointer-events-none absolute start-3.5 top-1/2 size-4 -translate-y-1/2"
              aria-hidden
            />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('search')}
              aria-label={t('search')}
              className="bg-wa-search text-wa-text placeholder:text-wa-text-secondary focus-visible:ring-wa-teal/40 h-9 rounded-lg border-0 ps-11 text-sm shadow-none focus-visible:ring-2"
            />
          </div>
          <Tabs
            value={section}
            onValueChange={(v) => {
              followed.current = selectedId;
              setSection(v as GroupSection);
            }}
          >
            <TabsList className="w-full">
              {GROUP_SECTIONS.map((value) => (
                <TabsTrigger key={value} value={value} className="flex-auto">
                  {t(`sections.${value}`)}
                  {value === 'waiting' && waiting.length > 0 && (
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {waiting.length}
                    </span>
                  )}
                  {value === 'waiting' &&
                    section !== 'waiting' &&
                    waiting.some((g) => g.has_new) && (
                      <NewMessagesDot label={t('sections.unread')} />
                    )}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="flex items-center gap-1">
            <div
              role="radiogroup"
              aria-label={t('filters.label')}
              className="flex min-w-0 gap-1"
            >
              {GROUP_LIST_CHIPS.map((value) => {
                const active = chip === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setChip(value)}
                    className={cn(
                      'h-7 shrink-0 rounded-full px-2.5 text-[12.5px] whitespace-nowrap transition-colors',
                      active
                        ? 'bg-wa-chip-active text-wa-teal font-medium'
                        : 'bg-wa-search text-wa-text-secondary hover:text-wa-text'
                    )}
                  >
                    {t(`filters.${value}`)}
                  </button>
                );
              })}
            </div>
            {numberOptions.length > 1 && (
              <select
                value={activeChannelId ?? ''}
                onChange={(e) => setChannelId(e.target.value || null)}
                aria-label={t('filters.number')}
                title={t('filters.number')}
                className={cn(
                  'bg-wa-search focus-visible:ring-wa-teal/40 ms-auto h-7 max-w-[9rem] min-w-0 truncate rounded-full border-0 px-2.5 text-[12.5px] outline-none focus-visible:ring-2',
                  activeChannelId
                    ? 'text-wa-teal font-medium'
                    : 'text-wa-text-secondary'
                )}
              >
                <option value="">{t('filters.allNumbers')}</option>
                {numberOptions.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label}
                  </option>
                ))}
              </select>
            )}
          </div>
          {canDelete && leftShown.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setDeleteOpen(true)}
              disabled={deleting}
              className="text-destructive hover:text-destructive w-full"
            >
              <Trash2 className="size-4" aria-hidden />
              {deleting
                ? t('deletingLeft')
                : t('deleteLeft', { count: leftShown.length })}
            </Button>
          )}
        </div>
      )}

      {/* `relative`: the rows hold `sr-only` text, which is absolutely
          positioned. Without a positioned ancestor its containing block
          is the page, so rows far down the list made the document
          taller than the screen and scrolling moved the whole page. */}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        {loaded?.partial && (
          <div
            role="alert"
            className="border-warning/30 bg-warning-soft text-foreground m-3 flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"
          >
            <span className="min-w-0 flex-1">{t('listPartial')}</span>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              {t('page.retry')}
            </Button>
          </div>
        )}
        {!loaded || hasWhapi === null ? (
          <LoadingState />
        ) : loaded.failed ? (
          <ErrorState
            message={t('loadFailed')}
            onRetry={retry}
            className="m-3"
          />
        ) : (all?.length ?? 0) === 0 ? (
          // With the read failed, nobody can say there are none.
          loaded.partial ? null : !hasWhapi ? (
            <EmptyState
              icon={UsersRound}
              title={t('noWhapiTitle')}
              hint={isAdmin ? t('noWhapiAdmin') : t('noWhapiOther')}
              className="m-3"
            >
              {isAdmin ? (
                <Link
                  href="/settings?tab=whatsapp"
                  className={buttonVariants({ variant: 'outline' })}
                >
                  <Settings className="size-4" aria-hidden />
                  {t('openSettings')}
                </Link>
              ) : null}
            </EmptyState>
          ) : (
            <EmptyState
              icon={UsersRound}
              title={t('emptyTitle')}
              hint={canCreate ? t('emptyBody') : t('emptyViewer')}
              className="m-3"
            >
              {canCreate ? (
                <Button variant="outline" onClick={openNew}>
                  <Plus className="size-4" aria-hidden />
                  {t('newGroup')}
                </Button>
              ) : null}
            </EmptyState>
          )
        ) : shown.length === 0 && !query.trim() && !filtering ? (
          <EmptyState
            icon={UsersRound}
            title={t('sections.emptyTitle')}
            hint={
              section === 'waiting' ? t('sections.emptyWaiting') : undefined
            }
            className="m-3"
          />
        ) : shown.length === 0 ? (
          <p className="text-wa-text-secondary px-6 py-12 text-center text-sm">
            {query.trim() && !filtering
              ? t('noMatches', { query: query.trim() })
              : t('noFilterMatches')}
          </p>
        ) : (
          <>
            {/* The tab is named for what these customers wait for. */}
            {section === 'waiting' && (
              <p className="text-muted-foreground bg-card-2 px-4 py-1.5 text-xs">
                {t('sections.waitingNote')}
              </p>
            )}
            <ul>
              {shown.map((g) => (
                <GroupRow
                  key={g.id}
                  group={g}
                  now={now}
                  selected={g.id === selectedId}
                />
              ))}
            </ul>
          </>
        )}
      </div>

      {canCreate && (
        <CreateGroupDialog
          key={dialogKey}
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          onCreated={onCreated}
        />
      )}
      {canDelete && (
        <ConfirmDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          title={t('deleteLeftTitle', { count: leftShown.length })}
          description={t('deleteLeftBody', { count: leftShown.length })}
          cancelLabel={t('page.cancel')}
          confirmLabel={t('deleteLeftConfirm')}
          onConfirm={() => void deleteLeft(leftShown)}
          destructive
        />
      )}
    </div>
  );
}

function GroupRow({
  group: g,
  now,
  selected,
}: {
  group: GroupListItem;
  now: Date;
  selected: boolean;
}) {
  const t = useTranslations('Groups');
  const locale = useLocale();
  const left = g.our_role === 'left';
  const activity = relativeActivity(g.last_message_at, now);
  // The row shows a compact time; the full wording is its tooltip.
  const rtf = new Intl.RelativeTimeFormat(locale, {
    numeric: 'auto',
    style: 'narrow',
  });
  const short =
    activity.unit === 'none'
      ? ''
      : activity.unit === 'now'
        ? rtf.format(0, 'second')
        : activity.unit === 'date'
          ? activity.date.toLocaleDateString(locale, {
              day: 'numeric',
              month: 'short',
              year:
                activity.date.getFullYear() === now.getFullYear()
                  ? undefined
                  : 'numeric',
            })
          : rtf.format(-activity.value, activity.unit);
  const long =
    activity.unit === 'none'
      ? t('activityNone')
      : activity.unit === 'now'
        ? t('activityNow')
        : t('activityAt', { when: short });
  const number = g.channel
    ? (g.channel.name ?? g.channel.phone ?? '')
    : t('numberRemoved');
  const submission = g.kind === 'submission';
  // A submission group's member count is not stored, so none is shown.
  const meta = [
    submission ? null : t('members', { count: g.participants_count }),
    number,
  ]
    .filter(Boolean)
    .join(' · ');
  const unreadText = unreadBadgeText(g.unread);

  return (
    <li>
      <Link
        href={groupHref(g)}
        aria-current={selected ? 'page' : undefined}
        className={cn(
          'flex w-full items-center gap-3 ps-3 text-start transition-colors',
          selected ? 'bg-wa-row-active' : 'hover:bg-wa-row-hover'
        )}
      >
        <span className={cn('shrink-0', left && 'opacity-60')}>
          {g.icon_url ? (
            // A WhatsApp-hosted picture; next/image would need its host
            // allow-listed for every gateway.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={browserMediaUrl(g.icon_url)}
              alt=""
              className="size-12 rounded-full object-cover"
            />
          ) : (
            <span
              className={cn(
                'flex size-12 items-center justify-center rounded-full text-sm font-semibold',
                AVATAR_TONES[avatarToneIndex(g.id, AVATAR_TONES.length)]
              )}
              aria-hidden
            >
              {groupInitials(g.name)}
            </span>
          )}
        </span>

        {/* The divider runs under the text only, past the avatar. */}
        <span
          className={cn(
            'border-wa-divider min-w-0 flex-1 self-stretch border-b py-3 pe-3',
            left && 'opacity-60'
          )}
        >
          <span className="flex items-baseline justify-between gap-2">
            <span
              className="text-wa-text truncate text-[15px] leading-5"
              title={g.name || undefined}
            >
              {g.name || '—'}
            </span>
            {short && (
              <span className="text-wa-text-secondary shrink-0 text-xs">
                <span aria-hidden title={long}>
                  {short}
                </span>
                <span className="sr-only">{long}</span>
              </span>
            )}
          </span>
          <span className="mt-0.5 flex items-center gap-2">
            <span
              className="text-wa-text-secondary min-w-0 flex-1 truncate text-[13px] leading-5"
              title={meta}
            >
              {meta}
            </span>
            {isPersonalGroup(g) && (
              <span
                className="bg-info-soft text-info shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-medium"
                title={t('personalBadgeTitle', { number })}
              >
                {t('personalBadge')}
              </span>
            )}
            {g.our_role === 'admin' && (
              <span className="bg-success-soft text-success shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-medium">
                {t('adminBadge')}
              </span>
            )}
            {left && (
              <span className="bg-wa-search text-wa-text-secondary shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-medium">
                {t('leftBadge')}
              </span>
            )}
            {submission && (
              <span className="bg-wa-search text-wa-text-secondary shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-medium">
                {t('caseBadge')}
              </span>
            )}
            {g.customer_absent && (
              <span className="bg-warning-soft text-warning shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-medium">
                {t('customerNotInGroup')}
              </span>
            )}
            {g.not_funded && (
              <NotFundedTag className="px-1.5 py-px text-[10.5px]" />
            )}
            {unreadText && (
              <span
                role="img"
                aria-label={t('unreadBadge', { count: g.unread })}
                className="bg-wa-green text-wa-green-fg flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-xs leading-none font-semibold"
              >
                {unreadText}
              </span>
            )}
          </span>
        </span>
      </Link>
    </li>
  );
}
