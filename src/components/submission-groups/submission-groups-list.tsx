'use client';

import { EmptyState } from '@/components/dashboard/empty-state';
import { ErrorState } from '@/components/dashboard/error-state';
import { LoadingState } from '@/components/dashboard/loading-state';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import {
  Archive,
  FolderKanban,
  Loader2,
  MessageSquareOff,
  Search,
  UserRound,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { NewMessagesDot } from '@/components/groups/new-messages-dot';
import { useCaseBanks } from '@/hooks/use-case-banks';
import type { CaseBankOption } from '@/lib/cases/ui';
import { relativeActivity } from '@/lib/groups/ui';
import { onSubmissionGroupRead } from '@/lib/submission-groups/mark-read';
import {
  appendPage,
  avatarTone,
  bankName,
  clearUnread,
  groupContactName,
  groupTitle,
  initialsOf,
  listUrl,
  mergeFirstPage,
  onlyMine,
  pageAfterReads,
  parseSgList,
  shortRef,
  notFundedTag,
  tabOfGroup,
  tabsAfterReads,
  trackerStatusChip,
  type SgListItem,
  type SgTab,
  type SgTabs,
  customerNotInGroup,
  unreadBadgeText,
  unreadOn,
  waModeOf,
} from '@/lib/submission-groups/ui';
import { createClient } from '@/lib/supabase/client';
import { cn } from '@/lib/utils';

import { BankSwatch, BankTag } from './bank-tag';
import { useSubmissionGroupsList } from './list-context';
import { NotFundedTag } from './not-funded-tag';

const SEARCH_DEBOUNCE_MS = 300;
/** Focus returns in bursts (alt-tab, devtools): one re-read per burst. */
const FOCUS_REFRESH_MS = 1000;

interface Loaded {
  groups: SgListItem[];
  /** 308: ENDED groups with new messages, above the Active list. */
  endedUnread?: SgListItem[];
  next: string | null;
  failed: boolean;
}

/** What an empty tab says, with no search, bank or "My groups" on. */
const EMPTY = {
  active: ['emptyActiveTitle', 'emptyActiveBody'],
  waiting: ['emptyWaitingTitle', 'emptyWaitingBody'],
  ended: ['emptyEndedTitle', 'emptyEndedBody'],
} as const;

/**
 * The left pane of /submission-groups: Active, "Funded or unfunded" (the
 * approved groups waiting for either) and Ended, searched server-side;
 * "My groups" narrows the loaded rows client-side.
 */
export function SubmissionGroupsList({
  selectedId,
}: {
  selectedId: string | null;
}) {
  const t = useTranslations('SubmissionGroups');
  const tl = useTranslations('SubmissionGroups.list');
  const [tab, setTab] = useState<SgTab>('active');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [mineOnly, setMineOnly] = useState(false);
  /** A case bank code: the server lists only that bank's groups. */
  const [bank, setBank] = useState<string | null>(null);
  const banks = useCaseBanks();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  /** Apart from `loaded`, which is blanked while a tab or search loads. */
  const [tabs, setTabs] = useState<SgTabs | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const seq = useRef(0);
  // Groups read since the last load or refresh started. A fetch already
  // in flight may have counted before the read, so every response drops
  // these counts rather than putting an old one back.
  const reads = useRef(new Set<string>());
  const { registerRefresh } = useSubmissionGroupsList();
  const current = useRef({ tab, q: debounced, bank });
  current.current = { tab, q: debounced, bank };

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(
    async (view: SgTab, q: string, bankCode: string | null) => {
      const mine = ++seq.current;
      reads.current.clear();
      setLoaded(null);
      try {
        const res = await fetch(listUrl(view, q, null, { bank: bankCode }), {
          cache: 'no-store',
        });
        if (!res.ok) throw new Error(String(res.status));
        const page = parseSgList(await res.json());
        if (mine === seq.current) {
          setLoaded({
            ...pageAfterReads(page, reads.current),
            next: page.next_cursor,
            failed: false,
          });
          setTabs(tabsAfterReads(page.tabs, reads.current));
        }
      } catch {
        if (mine === seq.current)
          setLoaded({ groups: [], next: null, failed: true });
      }
    },
    []
  );

  useEffect(() => {
    void load(tab, debounced, bank);
  }, [load, tab, debounced, bank]);

  // A group opened from a link or a bell is shown on its own tab: one that
  // is not among the rows is asked for. Once per opened group, and not
  // after the reader picked a tab: a group that moves while it is open does
  // not pull the list along.
  const followed = useRef<string | null>(null);
  const picks = useRef(0);
  const listed = [
    ...(loaded?.groups ?? []),
    ...(loaded?.endedUnread ?? []),
  ].some((g) => g.id === selectedId);
  useEffect(() => {
    if (followed.current === selectedId) return;
    followed.current = selectedId;
    if (!selectedId || listed) return;
    const picked = picks.current;
    void createClient()
      .from('submission_groups')
      .select('status, approved_at')
      .eq('id', selectedId)
      .maybeSingle()
      .then(({ data }) => {
        if (data && followed.current === selectedId && picks.current === picked)
          setTab(tabOfGroup(data));
      });
  }, [selectedId, listed]);
  const pickTab = (next: SgTab) => {
    picks.current += 1;
    setTab(next);
  };

  // Re-read the current view from the first page without blanking the
  // rows; a failed refresh keeps what is listed. The selection is a prop
  // (the route), so it is untouched.
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    reads.current.clear();
    const { tab: view, q, bank: bankCode } = current.current;
    try {
      const res = await fetch(listUrl(view, q, null, { bank: bankCode }), {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(String(res.status));
      const page = parseSgList(await res.json());
      if (mine === seq.current) {
        const fresh = pageAfterReads(page, reads.current);
        setLoaded((prev) => {
          const merged =
            prev && !prev.failed
              ? mergeFirstPage(
                  prev,
                  { groups: fresh.groups, next: page.next_cursor },
                  view,
                  page.tabs?.waiting
                )
              : { groups: fresh.groups, next: page.next_cursor };
          return { ...fresh, ...merged, failed: false };
        });
        setTabs(tabsAfterReads(page.tabs, reads.current));
      }
    } catch {
      // Keep the current rows; before the first load, show the retry
      // instead of a skeleton that never ends.
      if (mine === seq.current)
        setLoaded((p) => p ?? { groups: [], next: null, failed: true });
    }
  }, []);

  useEffect(
    () => registerRefresh(() => void refresh()),
    [registerRefresh, refresh]
  );

  // A read patches the rows in place: `refresh` restarts from page one,
  // which would drop what "Load more" added.
  useEffect(
    () =>
      onSubmissionGroupRead((id) => {
        reads.current.add(id);
        const read = new Set([id]);
        setTabs((prev) => tabsAfterReads(prev, read));
        setLoaded((prev) =>
          prev
            ? {
                ...prev,
                groups: clearUnread(prev.groups, read),
                endedUnread: clearUnread(prev.endedUnread ?? [], read),
              }
            : prev
        );
      }),
    []
  );

  useEffect(() => {
    let last = 0;
    const onFocus = () => {
      const at = Date.now();
      if (at - last < FOCUS_REFRESH_MS) return;
      last = at;
      void refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const loadMore = async () => {
    if (!loaded?.next) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const res = await fetch(listUrl(tab, debounced, loaded.next, { bank }), {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(String(res.status));
      const page = parseSgList(await res.json());
      const more = clearUnread(page.groups, reads.current);
      if (mine === seq.current)
        setLoaded((prev) =>
          prev
            ? {
                ...prev,
                groups: appendPage(prev.groups, more),
                next: page.next_cursor,
                failed: false,
              }
            : prev
        );
    } catch {
      // Keep what is listed; the button stays for another try.
    } finally {
      setLoadingMore(false);
    }
  };

  const searching = debounced.trim() !== '';
  const shown = loaded && !loaded.failed ? loaded.groups : null;
  const rows = shown ? (mineOnly ? onlyMine(shown) : shown) : null;
  const ended = loaded?.endedUnread ?? [];
  const endedUnread = mineOnly ? onlyMine(ended) : ended;
  const now = new Date();

  return (
    <div className="bg-card flex h-full min-h-0 w-full flex-col">
      <div className="border-border shrink-0 space-y-2 border-b px-3 pt-3 pb-2.5">
        <div className="flex items-center justify-between gap-2">
          <Button
            variant={mineOnly ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={mineOnly}
            title={tl('myGroupsHint')}
            onClick={() => setMineOnly((v) => !v)}
            className={cn('shrink-0', mineOnly && 'ring-ring/40 ring-1')}
          >
            <UserRound className="size-3.5" aria-hidden />
            {tl('myGroups')}
          </Button>
          {rows && (
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
              {loaded?.next
                ? tl('countMore', { count: rows.length })
                : tl('count', { count: rows.length })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              className="text-muted-foreground pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2"
              aria-hidden
            />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tl('search')}
              aria-label={tl('search')}
              className="h-8 ps-8 text-sm"
            />
          </div>
          {((banks && banks.length > 0) || bank !== null) && (
            <BankFilter banks={banks ?? []} value={bank} onChange={setBank} />
          )}
        </div>
        <Tabs value={tab} onValueChange={(v) => pickTab(v as SgTab)}>
          <TabsList className="w-full">
            <TabsTrigger value="active" className="flex-auto">
              {t('tabs.active')}
              {tab !== 'active' && unreadOn('active', tabs) && (
                <NewMessagesDot label={tl('tabUnread')} />
              )}
            </TabsTrigger>
            <TabsTrigger value="waiting" className="flex-auto">
              {t('tabs.waiting')}
              {/* "My groups" narrows the rows here, not this count. */}
              {tabs && tabs.waiting.length > 0 && !mineOnly && (
                <span className="text-muted-foreground text-xs tabular-nums">
                  {tabs.waiting.length}
                </span>
              )}
              {tab !== 'waiting' && unreadOn('waiting', tabs) && (
                <NewMessagesDot label={tl('tabUnread')} />
              )}
            </TabsTrigger>
            <TabsTrigger value="ended" className="flex-auto">
              {t('tabs.ended')}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {/* `relative`: the rows hold `sr-only` text, which is absolutely
          positioned. Without a positioned ancestor its containing block
          is the page, so rows far down the list made the document
          taller than the screen and scrolling moved the whole page. */}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        {endedUnread.length > 0 && (
          <nav aria-label={tl('endedUnread')}>
            <h3 className="text-muted-foreground bg-card-2 px-3 py-1.5 text-xs font-medium">
              {tl('endedUnread')}
            </h3>
            <ul>
              {endedUnread.map((g) => (
                <Row
                  key={g.id}
                  group={g}
                  now={now}
                  selected={g.id === selectedId}
                />
              ))}
            </ul>
          </nav>
        )}
        {!loaded ? (
          <LoadingState />
        ) : loaded.failed ? (
          <ErrorState
            message={t('loadFailed')}
            onRetry={() => void load(tab, debounced, bank)}
            className="m-3"
          />
        ) : rows && rows.length === 0 ? (
          loaded.next ? (
            // A filtered page can come back empty with more to read: never
            // claim there is nothing while Load more (below) can find more.
            <p className="text-muted-foreground px-4 py-10 text-center text-sm">
              {tl('emptySoFar')}
            </p>
          ) : searching && !mineOnly ? (
            <p className="text-muted-foreground px-4 py-10 text-center text-sm">
              {t('noMatches', { query: debounced.trim() })}
            </p>
          ) : bank !== null && !mineOnly ? (
            <p className="text-muted-foreground px-4 py-10 text-center text-sm">
              {tl('noBankMatches', {
                bank: banks?.find((b) => b.code === bank)?.name ?? bank,
              })}
            </p>
          ) : (
            <EmptyState
              icon={FolderKanban}
              title={mineOnly ? tl('emptyMineTitle') : t(EMPTY[tab][0])}
              hint={mineOnly ? tl('emptyMineBody') : t(EMPTY[tab][1])}
              className="m-3"
            />
          )
        ) : (
          <nav aria-label={tl('navLabel')}>
            {/* The tab is named for what these groups wait for. */}
            {tab === 'waiting' && (
              <p className="text-muted-foreground bg-card-2 px-3 py-1.5 text-xs">
                {t('notFundedTitle')}
              </p>
            )}
            <ul>
              {rows?.map((g) => (
                <Row
                  key={g.id}
                  group={g}
                  now={now}
                  selected={g.id === selectedId}
                />
              ))}
            </ul>
          </nav>
        )}
        {loaded && !loaded.failed && loaded.next && (
          <div className="flex justify-center px-3 py-3">
            <Button
              variant="outline"
              size="sm"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore && (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              )}
              {t('loadMore')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

const ALL_BANKS = '__all__';

/**
 * The bank filter beside the search: every bank of the workspace, each
 * with its tag colour. A picked code missing from the list (the list failed
 * to load) still shows, so the filter can always be cleared.
 */
function BankFilter({
  banks,
  value,
  onChange,
}: {
  banks: readonly CaseBankOption[];
  value: string | null;
  onChange: (code: string | null) => void;
}) {
  const tl = useTranslations('SubmissionGroups.list');
  const options =
    value !== null && !banks.some((b) => b.code === value)
      ? [...banks, { code: value, name: value }]
      : banks;
  const selected =
    value === null ? null : (options.find((b) => b.code === value) ?? null);
  return (
    <Select
      value={value ?? ALL_BANKS}
      onValueChange={(v) => {
        if (typeof v !== 'string') return;
        onChange(v === ALL_BANKS ? null : v);
      }}
    >
      <SelectTrigger
        aria-label={tl('bankFilter')}
        title={tl('bankFilter')}
        className={cn('w-36 shrink-0', selected && 'border-ring')}
      >
        <SelectValue>
          {selected ? (
            <>
              <BankSwatch code={selected.code} />
              <span className="truncate">{selected.name}</span>
            </>
          ) : (
            tl('allBanks')
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL_BANKS}>{tl('allBanks')}</SelectItem>
        {options.map((b) => (
          <SelectItem key={b.code} value={b.code}>
            <BankSwatch code={b.code} />
            {b.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const BADGE = 'shrink-0 rounded-full px-1.5 py-px text-xs font-medium';
const UNREAD_BADGE =
  'bg-wa-green text-wa-green-fg flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-xs leading-none font-semibold';

function Row({
  group: g,
  now,
  selected,
}: {
  group: SgListItem;
  now: Date;
  selected: boolean;
}) {
  const t = useTranslations('SubmissionGroups');
  const tl = useTranslations('SubmissionGroups.list');
  const locale = useLocale();
  const ended = g.status === 'ENDED';
  const activity = relativeActivity(
    ended ? g.ended_at : g.last_activity_at,
    now
  );
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const when =
    activity.unit === 'none'
      ? null
      : activity.unit === 'now'
        ? t('justNow')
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
  const named = groupTitle(g);
  const title = named ?? (g.contact ? tl('untitled') : t('contactRemoved'));
  const contactName = groupContactName(g);
  const chip = trackerStatusChip(g.submission_status);
  const noGroup = waModeOf(g) === 'none';
  const pending = g.pending && !ended && !noGroup;
  const archived = ended && g.archive;
  const noGroupBadge = noGroup && !ended;
  const customerAbsent = customerNotInGroup(g);
  const notFunded = notFundedTag(g);
  const unreadText = unreadBadgeText(g.unread);
  const bank = bankName(g);

  return (
    <li>
      <Link
        href={`/submission-groups/${g.id}`}
        aria-current={selected ? 'page' : undefined}
        className={cn(
          'border-border/60 focus-visible:ring-ring flex gap-3 border-b px-3 py-2.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset',
          selected ? 'bg-accent' : 'hover:bg-accent/50'
        )}
      >
        <span
          className={cn(
            'flex size-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold',
            avatarTone(title),
            ended && 'opacity-70'
          )}
          aria-hidden
        >
          {initialsOf(title)}
        </span>
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-sm font-medium',
                !named && 'text-muted-foreground italic'
              )}
              title={title}
            >
              {title}
            </span>
            {unreadText && (
              <span
                role="img"
                aria-label={tl('unreadBadge', { count: g.unread ?? 0 })}
                className={UNREAD_BADGE}
              >
                {unreadText}
              </span>
            )}
          </span>
          {contactName && (
            <span
              className="text-muted-foreground block truncate text-xs"
              title={contactName}
            >
              {tl('contactLine', { name: contactName })}
            </span>
          )}
          <span className="flex min-w-0 items-center gap-1.5 text-xs">
            <span
              className="text-muted-foreground shrink-0 font-mono text-xs"
              title={g.submission_ref}
            >
              {shortRef(g.submission_ref)}
            </span>
            {chip && (
              <span
                className={cn(
                  'min-w-0 truncate rounded-full px-1.5 py-px text-xs font-medium',
                  chip.chipClass
                )}
                title={chip.text}
                dir="auto"
              >
                {chip.text}
              </span>
            )}
            {when && (
              <span className="text-muted-foreground ms-auto shrink-0 ps-1 text-xs whitespace-nowrap">
                {ended ? t('endedAt', { when }) : when}
              </span>
            )}
          </span>
          {(bank ||
            notFunded ||
            noGroupBadge ||
            pending ||
            archived ||
            customerAbsent ||
            g.my_label) && (
            <span className="flex flex-wrap items-center gap-1 pt-0.5">
              {g.bank && bank && <BankTag code={g.bank.code} name={bank} />}
              {notFunded && <NotFundedTag className="px-1.5 py-px text-xs" />}
              {customerAbsent && (
                <span className={cn(BADGE, 'bg-warning-soft text-warning')}>
                  {tl('customerNotInGroup')}
                </span>
              )}
              {g.my_label && (
                <span className={cn(BADGE, 'bg-success-soft text-success')}>
                  {t(`labels.${g.my_label}`)}
                </span>
              )}
              {pending && (
                <span className={cn(BADGE, 'bg-warning-soft text-warning')}>
                  {t('pendingBadge')}
                </span>
              )}
              {archived && (
                <span
                  className={cn(
                    BADGE,
                    'bg-muted text-muted-foreground inline-flex items-center gap-1'
                  )}
                >
                  <Archive className="size-2.5" aria-hidden />
                  {t('archiveBadge')}
                </span>
              )}
              {noGroupBadge && (
                <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1 text-xs">
                  <MessageSquareOff className="size-3" aria-hidden />
                  {t('noWhatsappBadge')}
                </span>
              )}
            </span>
          )}
        </span>
      </Link>
    </li>
  );
}
