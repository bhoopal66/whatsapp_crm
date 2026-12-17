'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import {
  Briefcase,
  Copy,
  ExternalLink,
  FileX,
  Hourglass,
  Loader2,
  MessageCircleQuestion,
  Search,
  SlidersHorizontal,
  SquareArrowOutUpRight,
  TriangleAlert,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

import { useStageLabel } from '@/hooks/use-stage-label';
import {
  CaseViewsMenu,
  MentionsChip,
  SnoozeChip,
  SnoozedControl,
} from '@/components/cases/case-views-menu';
import { CsatAverages } from '@/components/cases/csat-averages';
import { ErrorState } from '@/components/dashboard/error-state';
import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { copyWithToast } from '@/components/context-menu/app-context-menu';
import {
  useContextMenuItems,
  type ContextMenuEntry,
} from '@/components/context-menu/registry';
import { useAuth } from '@/hooks/use-auth';
import { useLedTeam } from '@/hooks/use-led-team';
import { cachedQuery, REFERENCE_CACHE_TTL_MS } from '@/lib/client-cache';
import {
  commitDraft,
  initialInboxUrl,
  inboxUrlSearch,
  reconcileInboxUrl,
  settleInboxUrl,
  typeDraft,
  writeFilters,
  type InboxUrlState,
} from '@/lib/cases/inbox-url';
import { refreshedList, rereadInbox } from '@/lib/cases/inbox-refresh';
import { mergeTeamPages, teamInboxUrls } from '@/lib/cases/team-view';
import { LEAD_CHIP } from '@/lib/cases/lead-form';
import {
  activeFilterCount,
  appendRows,
  caseStatusView,
  contactPersonLine,
  EMPTY_FILTERS,
  effectiveSnoozed,
  snoozedDefault,
  formatAed,
  stageFilterOptions,
  inboxUrl,
  INBOX_SORTS,
  moreFiltersCount,
  NO_ACTIVITY_DAYS_DEFAULT,
  NO_ACTIVITY_DAYS_MAX,
  parseBanks,
  parseDays,
  parseInboxPage,
  PRIORITIES,
  SLA_STATES,
  type CaseBankOption,
  type InboxFilters,
  type InboxPage,
  type InboxRow,
  type InboxSlaState,
} from '@/lib/cases/ui';
import { SEARCH_MAX_LENGTH } from '@/lib/cases/search';
import type { CasePriority } from '@/lib/cases/types';
import { relativeActivity } from '@/lib/groups/ui';
import { CaseRefTag } from '@/components/cases/case-ref-tag';
import { startCatchUp } from '@/lib/realtime/catch-up';
import { createClient } from '@/lib/supabase/client';
import { withChosenPerson } from '@/lib/members/person-label';
import { cn } from '@/lib/utils';

/** A pause in typing this long commits the search. */
const SEARCH_PAUSE_MS = 400;
/** A write to the URL is read back long before this. */
const URL_SETTLE_MS = 2000;

/** The Select's value for "no filter" (an item value cannot be empty). */
const ALL = '__all__';
/** The agent filter's "My team" value (`?team=1`, never sent to the API). */
const MY_TEAM = '__team__';

// supabase.channel(name) hands back a channel still being removed.
let topicSeq = 0;

/** One page of the list; rejects when it could not be read. */
async function readInboxPage(url: string, signal: AbortSignal) {
  const res = await fetch(url, { cache: 'no-store', signal });
  if (!res.ok) throw new Error(String(res.status));
  return parseInboxPage(await res.json());
}

interface Loaded {
  rows: InboxRow[];
  next: string | null;
  error: null | 'invalid' | 'failed';
  /** "My team": a person had more cases than one page holds. */
  truncated?: boolean;
}

const SLA_CHIP: Record<InboxSlaState, string> = {
  on_track: 'bg-success-soft text-success ring-1 ring-success/30 ring-inset',
  due_soon: 'bg-warning-soft text-warning ring-1 ring-warning/30 ring-inset',
  overdue:
    'bg-destructive-soft text-destructive ring-1 ring-destructive/30 ring-inset',
};

/** Only the raised priorities get a chip; low and normal stay quiet. */
const PRIORITY_CHIP: Partial<Record<CasePriority, string>> = {
  high: 'bg-warning-soft text-warning ring-1 ring-warning/30 ring-inset',
  urgent:
    'bg-destructive-soft text-destructive ring-1 ring-destructive/30 ring-inset',
};

/** The shared Switch's unchecked track (bg-muted) vanishes on a white
 * card; the filter bar gives it the input line colour instead. */
const SWITCH_OFF = 'data-[unchecked]:bg-input';

const chip =
  'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium';

/** The workspace's case banks; null while loading, [] on any failure. */
function useCaseBanks(): CaseBankOption[] | null {
  const { accountId } = useAuth();
  const [banks, setBanks] = useState<CaseBankOption[] | null>(null);
  useEffect(() => {
    if (!accountId) return;
    let live = true;
    cachedQuery(`case-banks:${accountId}`, REFERENCE_CACHE_TTL_MS, async () => {
      const res = await fetch('/api/cases/config/banks', {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(String(res.status));
      return parseBanks(await res.json());
    })
      .catch(() => [] as CaseBankOption[])
      .then((list) => {
        if (live) setBanks(list);
      });
    return () => {
      live = false;
    };
  }, [accountId]);
  return banks;
}

/** /cases — the coordinator inbox (module 019). */
export function CasesInbox() {
  const t = useTranslations('Cases');
  const pathname = usePathname();
  const search = useSearchParams().toString();
  // What the person asked for last, kept in step with the URL. Adjusted
  // during render, so an outside change (Back, a link) shows at once.
  const [held, setHeld] = useState(() => initialInboxUrl(search));
  const url = reconcileInboxUrl(held, search);
  if (url !== held) setHeld(url);
  // The same value for handlers and timers, whose closures may be older
  // than the last change.
  const latest = useRef(held);
  useEffect(() => {
    latest.current = reconcileInboxUrl(latest.current, search);
  }, [search]);

  const apply = useCallback(
    (next: InboxUrlState) => {
      const prev = latest.current;
      if (next === prev) return;
      latest.current = next;
      setHeld(next);
      // Not router.replace: that asks the server for the page (~700 ms)
      // before the URL moves, and the list is fetched here anyway.
      if (next.own.length > prev.own.length) {
        const qs = inboxUrlSearch(next);
        window.history.replaceState(null, '', qs ? `?${qs}` : pathname);
      }
    },
    [pathname]
  );
  useEffect(() => {
    if (held.own.length === 0) return;
    const id = setTimeout(
      () => apply(settleInboxUrl(latest.current)),
      URL_SETTLE_MS
    );
    return () => clearTimeout(id);
  }, [held.own, apply]);

  const { filters, draft } = url;
  useEffect(() => {
    const id = setTimeout(
      () => apply(commitDraft(latest.current)),
      SEARCH_PAUSE_MS
    );
    return () => clearTimeout(id);
  }, [draft, apply]);
  const searchBox: SearchBoxProps = {
    draft,
    onType: (v) => apply(typeDraft(latest.current, v)),
    onCommit: () => apply(commitDraft(latest.current)),
  };

  // "My team" (team leader and up): the cases of the people in the teams
  // they lead, and their own. A filter over what the inbox already
  // returns them; kept in the URL beside the API filters, never sent.
  const team = useLedTeam();
  const teamView = team.canLead && url.team;
  const teamIds = teamView ? team.ids : null;
  // A change that names the agent (clearing the filters, applying a saved
  // view) leaves "My team"; any other filter change keeps it.
  const setFilters = (next: Partial<InboxFilters>) =>
    apply(writeFilters(latest.current, next));
  const setAgent = (value: string | null) =>
    value === MY_TEAM
      ? apply(writeFilters(latest.current, { agent: null }, true))
      : apply(writeFilters(latest.current, { agent: value }));

  const banks = useCaseBanks();
  const { members, nameOf } = useWorkspaceMembers();
  const agents = useMemo(
    () =>
      members
        .filter((m) => !m.deactivated_at)
        .map((m) => ({ id: m.user_id, name: m.full_name || m.email }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [members]
  );

  const { accountId } = useAuth();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const seq = useRef(0);
  // The list request in flight. A newer one aborts it: a search scans
  // many pages, and the server should not finish one nobody waits for.
  const inFlight = useRef<AbortController | null>(null);
  const begin = () => {
    inFlight.current?.abort();
    inFlight.current = new AbortController();
    return { mine: ++seq.current, signal: inFlight.current.signal };
  };
  useEffect(() => () => inFlight.current?.abort(), []);

  const apiUrl = inboxUrl(filters, null);
  const load = useCallback(async (url: string) => {
    const { mine, signal } = begin();
    setLoaded(null);
    try {
      const res = await fetch(url, { cache: 'no-store', signal });
      if (res.status === 422) {
        if (mine === seq.current)
          setLoaded({ rows: [], next: null, error: 'invalid' });
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const page = parseInboxPage(await res.json());
      if (mine === seq.current)
        setLoaded({ rows: page.rows, next: page.nextCursor, error: null });
    } catch {
      if (mine === seq.current)
        setLoaded({ rows: [], next: null, error: 'failed' });
    }
  }, []);

  // One page per person, merged (`lib/cases/team-view.ts`).
  const teamKey = teamIds ? teamInboxUrls(filters, teamIds).join('\n') : null;
  const loadTeam = useCallback(
    async (urls: string[]) => {
      const { mine, signal } = begin();
      setLoaded(null);
      try {
        const answers = await Promise.all(
          urls.map((url) => fetch(url, { cache: 'no-store', signal }))
        );
        if (answers.some((res) => res.status === 422)) {
          if (mine === seq.current)
            setLoaded({ rows: [], next: null, error: 'invalid' });
          return;
        }
        if (answers.some((res) => !res.ok)) throw new Error('team');
        const pages = await Promise.all(
          answers.map(async (res) => parseInboxPage(await res.json()))
        );
        const merged = mergeTeamPages(pages, filters.sort, new Date());
        if (mine === seq.current)
          setLoaded({
            rows: merged.rows,
            next: null,
            error: null,
            truncated: merged.truncated,
          });
      } catch {
        if (mine === seq.current)
          setLoaded({ rows: [], next: null, error: 'failed' });
      }
    },
    [filters.sort]
  );

  useEffect(() => {
    if (teamView) {
      // Wait for the roster rather than flash everyone's cases.
      if (teamKey === null) {
        begin();
        setLoaded(null);
      } else void loadTeam(teamKey.split('\n'));
      return;
    }
    void load(apiUrl);
  }, [load, apiUrl, teamView, teamKey, loadTeam]);
  const reload = () =>
    teamKey !== null ? void loadTeam(teamKey.split('\n')) : void load(apiUrl);

  // Read again in place after a gap: what is listed stays until the answer,
  // and for good when there is none (`startCatchUp` retries).
  const refresh = async () => {
    const signal = inFlight.current?.signal;
    if (!loaded || loaded.error === 'invalid' || !signal) return;
    if (teamView && teamKey === null) return;
    if (loadingMore) throw new Error('loading more');
    const mine = seq.current;
    try {
      let truncated: boolean | undefined;
      let fresh: InboxPage;
      if (teamKey !== null) {
        const pages = await Promise.all(
          teamKey.split('\n').map((url) => readInboxPage(url, signal))
        );
        const merged = mergeTeamPages(pages, filters.sort, new Date());
        fresh = { rows: merged.rows, nextCursor: null };
        truncated = merged.truncated;
      } else {
        fresh = await rereadInbox(
          (after, limit) =>
            readInboxPage(inboxUrl(filters, after, limit), signal),
          loaded.rows.length
        );
      }
      if (mine !== seq.current) return;
      setLoaded((prev) => {
        if (!prev) return prev;
        const list = refreshedList(
          { rows: prev.rows, nextCursor: prev.next },
          fresh
        );
        return {
          rows: list.rows,
          next: list.nextCursor,
          error: null,
          truncated,
        };
      });
    } catch (err) {
      // The filters changed meanwhile: that load is the fresh one.
      if (mine !== seq.current) return;
      throw err;
    }
  };
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  });
  useEffect(() => {
    if (!accountId) return;
    const supabase = createClient();
    const live = startCatchUp(() => refreshRef.current());
    // No cases table is published to realtime: the channel only tells when
    // the connection is back.
    const channel = supabase
      .channel(`cases-list:${accountId}:${++topicSeq}`)
      .subscribe(live.onStatus);
    return () => {
      live.stop();
      supabase.removeChannel(channel);
    };
  }, [accountId]);

  const loadMore = async () => {
    if (!loaded?.next) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const res = await fetch(inboxUrl(filters, loaded.next), {
        cache: 'no-store',
        signal: inFlight.current?.signal,
      });
      if (!res.ok) throw new Error(String(res.status));
      const page = parseInboxPage(await res.json());
      if (mine === seq.current)
        setLoaded((prev) =>
          prev
            ? {
                rows: appendRows(prev.rows, page.rows),
                next: page.nextCursor,
                error: null,
              }
            : prev
        );
    } catch {
      // Keep what is listed; the button stays for another try. A list
      // replaced meanwhile aborted this one: nothing to say.
      if (mine === seq.current) toast.error(t('loadMoreFailed'));
    } finally {
      setLoadingMore(false);
    }
  };

  const narrowed = activeFilterCount(filters) + (teamView ? 1 : 0);
  const now = new Date();
  const loadMoreButton = loaded?.next ? (
    <div className="flex justify-center">
      <Button
        variant="outline"
        size="sm"
        disabled={loadingMore}
        onClick={() => void loadMore()}
      >
        {loadingMore && <Loader2 className="size-4 animate-spin" aria-hidden />}
        {t('loadMore')}
      </Button>
    </div>
  ) : null;

  return (
    <div className="w-full space-y-4">
      {/* On a phone the three buttons take the width: the line goes above. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <p className="text-muted-foreground min-w-0 text-sm">{t('subtitle')}</p>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <CaseViewsMenu filters={filters} setFilters={setFilters} />
          <Button
            variant="outline"
            size="sm"
            className="md:hidden"
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen((o) => !o)}
          >
            <SlidersHorizontal className="size-4" aria-hidden />
            {t('filtersButton')}
            {narrowed > 0 && (
              <span className="bg-primary text-primary-foreground rounded-full px-1.5 text-xs">
                {narrowed}
              </span>
            )}
          </Button>
        </div>
      </div>

      <SearchBox {...searchBox} className="md:hidden" />

      <FilterBar
        searchBox={searchBox}
        className={cn(filtersOpen ? 'block' : 'hidden', 'md:block')}
        filters={filters}
        setFilters={setFilters}
        banks={banks ?? []}
        agents={agents}
        agentValue={teamView ? MY_TEAM : filters.agent}
        teamOption={team.canLead}
        onAgent={setAgent}
        narrowed={narrowed}
        rows={loaded?.rows ?? []}
      />

      {teamView && team.ids !== null && team.ids.length <= 1 && (
        <p className="text-muted-foreground text-sm" role="note">
          {t('team.noTeam')}
        </p>
      )}

      {teamView && team.failed ? (
        <ErrorState message={t('team.loadFailed')} onRetry={team.retry} />
      ) : !loaded ? (
        <ul className="space-y-2" aria-hidden>
          {[0, 1, 2, 3].map((i) => (
            <li
              key={i}
              className="border-border bg-card space-y-2 rounded-xl border p-4"
            >
              <span className="bg-muted block h-4 w-1/3 animate-pulse rounded" />
              <span className="bg-muted block h-3 w-2/3 animate-pulse rounded" />
            </li>
          ))}
        </ul>
      ) : loaded.error ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-destructive text-sm">
            {loaded.error === 'invalid' ? t('invalidFilters') : t('loadFailed')}
          </p>
          {loaded.error === 'invalid' ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setFilters(EMPTY_FILTERS)}
            >
              {t('clearFilters')}
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={reload}>
              {t('retry')}
            </Button>
          )}
        </div>
      ) : loaded.rows.length === 0 ? (
        <div className="border-border flex flex-col items-center gap-3 rounded-xl border border-dashed px-4 py-12 text-center">
          <span className="bg-muted text-muted-foreground flex size-12 items-center justify-center rounded-full">
            <Briefcase className="size-5" aria-hidden />
          </span>
          <p className="font-semibold">
            {loaded.next
              ? t('noMatchesYetTitle')
              : narrowed > 0
                ? t('noMatchesTitle')
                : t('emptyTitle')}
          </p>
          <p className="text-muted-foreground max-w-md text-sm">
            {loaded.next
              ? t('noMatchesYetBody')
              : narrowed > 0
                ? t('noMatchesBody')
                : t('emptyBody')}
          </p>
          {/* A search reads a bounded number of pages at a time. */}
          {loadMoreButton}
          {narrowed > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setFilters(EMPTY_FILTERS)}
            >
              {t('clearFilters')}
            </Button>
          )}
        </div>
      ) : (
        <>
          <CasesTable rows={loaded.rows} now={now} nameOf={nameOf} />
          <ul className="space-y-2 md:hidden">
            {loaded.rows.map((r) => (
              <CaseCard key={r.caseId} row={r} now={now} nameOf={nameOf} />
            ))}
          </ul>
          {loaded.truncated && (
            <p className="text-muted-foreground text-center text-sm">
              {t('team.truncated')}
            </p>
          )}
          {loadMoreButton}
        </>
      )}
      <CsatAverages />
    </div>
  );
}

// ------------------------------------------------------------
// Filters
// ------------------------------------------------------------

function FilterSelect({
  label,
  allLabel,
  value,
  options,
  onChange,
}: {
  label: string;
  /** Null: the select always holds a value (the sort). */
  allLabel: string | null;
  value: string | null;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (v: string | null) => void;
}) {
  const current = value ?? ALL;
  const shown =
    value === null
      ? (allLabel ?? '')
      : (options.find((o) => o.value === value)?.label ?? value);
  // A value from a shared link that is not (yet) an option still shows.
  const all =
    value !== null && !options.some((o) => o.value === value)
      ? [...options, { value, label: value }]
      : options;
  return (
    <div className="min-w-0 space-y-1">
      <Label className="text-muted-foreground text-xs">{label}</Label>
      <Select
        value={current}
        onValueChange={(v) => {
          if (typeof v !== 'string') return;
          onChange(v === ALL ? null : v);
        }}
      >
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue>{shown}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {allLabel !== null && <SelectItem value={ALL}>{allLabel}</SelectItem>}
          {all.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function Toggle({
  id,
  label,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={(v) => onChange(!!v)}
        className={SWITCH_OFF}
      />
      <Label htmlFor={id} className="text-sm font-normal">
        {label}
      </Label>
    </div>
  );
}

interface SearchBoxProps {
  draft: string;
  onType: (value: string) => void;
  onCommit: () => void;
}

/** The text reaches the URL on blur, Enter or a pause in typing. */
function SearchBox({
  draft,
  onType,
  onCommit,
  className,
}: SearchBoxProps & { className?: string }) {
  const t = useTranslations('Cases');
  return (
    <div className={cn('relative', className)}>
      <Search
        className="text-muted-foreground pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2"
        aria-hidden
      />
      <Input
        type="search"
        inputMode="search"
        maxLength={SEARCH_MAX_LENGTH}
        aria-label={t('search.label')}
        placeholder={t('search.placeholder')}
        className="ps-8"
        value={draft}
        onChange={(e) => onType(e.target.value)}
        onBlur={onCommit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onCommit();
        }}
      />
    </div>
  );
}

function FilterBar({
  className,
  searchBox,
  filters: f,
  setFilters,
  banks,
  agents,
  agentValue,
  teamOption,
  onAgent,
  narrowed,
  rows,
}: {
  className?: string;
  searchBox: SearchBoxProps;
  filters: InboxFilters;
  setFilters: (next: Partial<InboxFilters>) => void;
  banks: CaseBankOption[];
  agents: Array<{ id: string; name: string }>;
  /** The agent filter's value: an agent id, "My team" or null for all. */
  agentValue: string | null;
  /** Offer "My team" (team leader and up). */
  teamOption: boolean;
  onAgent: (value: string | null) => void;
  narrowed: number;
  rows: readonly { stage: string }[];
}) {
  const t = useTranslations('Cases');
  const showStage = useStageLabel();

  // The day count being typed; it reaches the URL on blur or Enter.
  const urlDays = f.noActivityDays === null ? '' : String(f.noActivityDays);
  const [daysDraft, setDaysDraft] = useState(urlDays);
  const [daysSeen, setDaysSeen] = useState(urlDays);
  if (daysSeen !== urlDays) {
    setDaysSeen(urlDays);
    setDaysDraft(urlDays);
  }
  const [moreOpen, setMoreOpen] = useState(false);
  const moreCount = moreFiltersCount(f);

  const commitDays = () => {
    const days = parseDays(daysDraft);
    if (days === null) setDaysDraft(urlDays);
    else if (days !== f.noActivityDays) setFilters({ noActivityDays: days });
  };

  return (
    <div
      className={cn(
        'border-border bg-card space-y-3 rounded-xl border p-3',
        className
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {/* On phones the box stands above the list, outside this bar. */}
        <SearchBox
          {...searchBox}
          className="hidden min-w-0 flex-1 basis-64 md:block"
        />
        <Button
          variant="outline"
          size="sm"
          aria-expanded={moreOpen}
          aria-controls="cases-more-filters"
          onClick={() => setMoreOpen((o) => !o)}
        >
          <SlidersHorizontal className="size-4" aria-hidden />
          {t('filters.more')}
          {moreCount > 0 && (
            <span className="bg-primary text-primary-foreground rounded-full px-1.5 text-xs">
              {t('filters.moreCount', { count: moreCount })}
            </span>
          )}
        </Button>
        {narrowed > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setFilters({ ...EMPTY_FILTERS, sort: f.sort })}
          >
            <X className="size-4" aria-hidden />
            {t('clearFilters')}
          </Button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        <FilterSelect
          label={t('filters.bank')}
          allLabel={t('filters.allBanks')}
          value={f.bank}
          options={banks.map((b) => ({ value: b.code, label: b.name }))}
          onChange={(bank) => setFilters({ bank })}
        />
        <FilterSelect
          label={t('filters.stage')}
          allLabel={t('filters.allStages')}
          value={f.stage}
          options={stageFilterOptions(rows, f.stage).map((s) => ({
            value: s,
            label: showStage(s),
          }))}
          onChange={(stage) => setFilters({ stage })}
        />
        <FilterSelect
          label={t('filters.agent')}
          allLabel={t('filters.allAgents')}
          value={agentValue}
          options={[
            ...(teamOption
              ? [{ value: MY_TEAM, label: t('team.myTeam') }]
              : []),
            ...withChosenPerson(
              agents,
              agentValue === MY_TEAM ? null : agentValue,
              t('unknownPerson')
            ).map((a) => ({ value: a.id, label: a.name })),
          ]}
          onChange={onAgent}
        />
        <FilterSelect
          label={t('filters.priority')}
          allLabel={t('filters.allPriorities')}
          value={f.priority}
          options={PRIORITIES.map((p) => ({
            value: p,
            label: t(`priorities.${p}`),
          }))}
          onChange={(p) => setFilters({ priority: p as CasePriority | null })}
        />
        <FilterSelect
          label={t('filters.sla')}
          allLabel={t('filters.allSla')}
          value={f.slaState}
          options={SLA_STATES.map((s) => ({ value: s, label: t(`sla.${s}`) }))}
          onChange={(s) => setFilters({ slaState: s as InboxSlaState | null })}
        />
        <FilterSelect
          label={t('filters.sort')}
          allLabel={null}
          value={f.sort}
          options={INBOX_SORTS.map((s) => ({
            value: s,
            label: t(`sorts.${s}`),
          }))}
          onChange={(s) =>
            setFilters({ sort: (s ?? 'most_overdue') as InboxFilters['sort'] })
          }
        />
      </div>
      {moreOpen && (
        <div
          id="cases-more-filters"
          className="border-border flex flex-wrap items-center gap-x-5 gap-y-3 border-t pt-3"
        >
          <Toggle
            id="cases-customer-waiting"
            label={t('filters.customerWaiting')}
            checked={f.customerWaiting}
            onChange={(customerWaiting) => setFilters({ customerWaiting })}
          />
          <Toggle
            id="cases-documents-missing"
            label={t('filters.documentsMissing')}
            checked={f.documentsMissing}
            onChange={(documentsMissing) => setFilters({ documentsMissing })}
          />
          <Toggle
            id="cases-bank-query"
            label={t('filters.bankQueryOpen')}
            checked={f.bankQueryOpen}
            onChange={(bankQueryOpen) => setFilters({ bankQueryOpen })}
          />
          <div className="flex items-center gap-2">
            <Switch
              id="cases-no-activity"
              checked={f.noActivityDays !== null}
              className={SWITCH_OFF}
              onCheckedChange={(on) =>
                setFilters({
                  noActivityDays: on
                    ? (parseDays(daysDraft) ?? NO_ACTIVITY_DAYS_DEFAULT)
                    : null,
                })
              }
            />
            <Label htmlFor="cases-no-activity" className="text-sm font-normal">
              {t('filters.noActivity')}
            </Label>
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={NO_ACTIVITY_DAYS_MAX}
              aria-label={`${t('filters.noActivity')} (${t('filters.noActivityDays')})`}
              className="disabled:bg-muted h-8 w-20 disabled:opacity-70"
              disabled={f.noActivityDays === null}
              value={f.noActivityDays === null ? '' : daysDraft}
              onChange={(e) => setDaysDraft(e.target.value)}
              onBlur={commitDays}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitDays();
              }}
            />
            <span className="text-muted-foreground text-sm">
              {t('filters.noActivityDays')}
            </span>
          </div>
          <Toggle
            id="cases-include-closed"
            label={t('filters.includeClosed')}
            checked={f.includeClosed}
            onChange={(includeClosed) => setFilters({ includeClosed })}
          />
          <SnoozedControl
            value={effectiveSnoozed(f)}
            onChange={(m) =>
              setFilters({ snoozed: m === snoozedDefault(f.q) ? null : m })
            }
          />
          <MentionsChip
            on={f.mentionedMe}
            onChange={(mentionedMe) => setFilters({ mentionedMe })}
          />
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------
// Rows
// ------------------------------------------------------------

type NameOf = (userId: string) => string | null;

/** "3 hours ago" / "just now" / "12 Oct", or null when unknown. */
function useRelative() {
  const t = useTranslations('Cases');
  const locale = useLocale();
  return (iso: string | null, now: Date): string | null => {
    const a = relativeActivity(iso, now);
    if (a.unit === 'none') return null;
    if (a.unit === 'now') return t('justNow');
    if (a.unit === 'date')
      return a.date.toLocaleDateString(locale, {
        day: 'numeric',
        month: 'short',
        year:
          a.date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
      });
    return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(
      -a.value,
      a.unit
    );
  };
}

/** The pieces both layouts show, worded once. */
function useRowView(row: InboxRow, now: Date, nameOf: NameOf) {
  const t = useTranslations('Cases');
  const locale = useLocale();
  const relative = useRelative();
  const when = relative(row.lastActivityAt, now);
  const who = row.lastTouchedBy
    ? (nameOf(row.lastTouchedBy) ?? t('unknownPerson'))
    : null;
  const due = row.dueAt ? new Date(row.dueAt) : null;
  return {
    customer: row.contactName ?? t('noCustomer'),
    person: contactPersonLine(row.contactName, row.contactOwnName),
    bank: row.bankName ?? row.bankCode ?? t('noBank'),
    product: [row.product, formatAed(row.amount, locale)]
      .filter(Boolean)
      .join(' · '),
    agent: row.agentId
      ? (nameOf(row.agentId) ?? t('unknownPerson'))
      : t('unassigned'),
    // Most cases have none: "No coordinator" on every row is noise.
    coordinator: row.coordinatorId
      ? (nameOf(row.coordinatorId) ?? t('unknownPerson'))
      : null,
    lastActivity: when && who ? t('byWhom', { when, name: who }) : when,
    due:
      due && Number.isFinite(due.getTime())
        ? due.toLocaleString(locale, {
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
          })
        : null,
  };
}

/**
 * Right-click actions for one inbox row (both layouts). No "Open
 * customer page": the inbox reads the customer's name on the service
 * role, so it does not tell whether this caller may open the contact.
 */
function useCaseRowMenu(ref: RefObject<Element | null>, row: InboxRow) {
  const tMenu = useTranslations('ContextMenu');
  const router = useRouter();
  useContextMenuItems(ref, (): ContextMenuEntry[] => {
    const copied = { copied: tMenu('copied'), failed: tMenu('copyFailed') };
    const href = `/cases/${row.caseId}`;
    const items: ContextMenuEntry[] = [
      {
        id: 'open',
        label: tMenu('records.openCase'),
        icon: ExternalLink,
        onSelect: () => router.push(href),
      },
      {
        id: 'openNewTab',
        label: tMenu('records.openNewTab'),
        icon: SquareArrowOutUpRight,
        onSelect: () => void window.open(href, '_blank', 'noopener,noreferrer'),
      },
      { type: 'separator' },
    ];
    const { contactName, submissionRef } = row;
    if (contactName) {
      items.push({
        id: 'copyCustomerName',
        label: tMenu('records.copyCustomerName'),
        icon: Copy,
        onSelect: () => void copyWithToast(contactName, copied),
      });
    }
    if (submissionRef) {
      items.push({
        id: 'copySubmissionId',
        label: tMenu('records.copySubmissionId'),
        icon: Copy,
        onSelect: () => void copyWithToast(submissionRef, copied),
      });
    }
    return items;
  });
}

function Chips({ row, now }: { row: InboxRow; now: Date }) {
  const t = useTranslations('Cases');
  const priority = PRIORITY_CHIP[row.priority];
  const showStage = useStageLabel();
  const status = caseStatusView(row, showStage);
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className={cn(chip, status.chipClass)}>{status.text}</span>
      {/* A NEW- number already says "no submission yet" (356). */}
      {row.isLead && !row.refNumber && (
        <span className={cn(chip, LEAD_CHIP)}>{t('leadChip')}</span>
      )}
      {row.slaState && (
        <span className={cn(chip, SLA_CHIP[row.slaState])}>
          {t(`sla.${row.slaState}`)}
        </span>
      )}
      {priority && (
        <span className={cn(chip, priority)}>
          {t(`priorities.${row.priority}`)}
        </span>
      )}
      {row.closedAt && (
        <span className={cn(chip, 'bg-muted text-muted-foreground')}>
          {t('closed')}
        </span>
      )}
      <SnoozeChip row={row} now={now} className={chip} />
    </span>
  );
}

function Flags({ row }: { row: InboxRow }) {
  const t = useTranslations('Cases');
  const flags: Array<{
    key: string;
    icon: typeof Hourglass;
    text: string;
    urgent?: boolean;
  }> = [];
  if (row.customerWaiting)
    flags.push({
      key: 'waiting',
      icon: Hourglass,
      text: t('flags.customerWaiting'),
    });
  if (row.documentsMissing > 0)
    flags.push({
      key: 'docs',
      icon: FileX,
      text: t('flags.documentsMissing', { count: row.documentsMissing }),
    });
  if (row.bankQueryOpen)
    flags.push({
      key: 'query',
      icon: MessageCircleQuestion,
      text: t('flags.bankQuery'),
    });
  if (row.openTaskOverdueCount > 0)
    flags.push({
      key: 'tasks',
      icon: TriangleAlert,
      text: t('flags.overdueTasks', { count: row.openTaskOverdueCount }),
      urgent: true,
    });
  if (flags.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs font-medium">
      {flags.map(({ key, icon: Icon, text, urgent }) => (
        <span
          key={key}
          className={cn(
            'inline-flex items-center gap-1',
            urgent ? 'text-destructive' : 'text-warning'
          )}
        >
          <Icon className="size-3.5" aria-hidden />
          {text}
        </span>
      ))}
    </span>
  );
}

function CasesTable({
  rows,
  now,
  nameOf,
}: {
  rows: InboxRow[];
  now: Date;
  nameOf: NameOf;
}) {
  const t = useTranslations('Cases');
  return (
    <div className="border-border bg-card hidden rounded-xl border md:block">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('columns.customer')}</TableHead>
            <TableHead>{t('columns.bank')}</TableHead>
            <TableHead>{t('columns.stage')}</TableHead>
            <TableHead>{t('columns.people')}</TableHead>
            <TableHead>{t('columns.lastActivity')}</TableHead>
            <TableHead>{t('columns.due')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRowView key={r.caseId} row={r} now={now} nameOf={nameOf} />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function TableRowView({
  row,
  now,
  nameOf,
}: {
  row: InboxRow;
  now: Date;
  nameOf: NameOf;
}) {
  const t = useTranslations('Cases');
  const v = useRowView(row, now, nameOf);
  const rowRef = useRef<HTMLTableRowElement>(null);
  useCaseRowMenu(rowRef, row);
  return (
    // The customer link is stretched over the whole row.
    <TableRow ref={rowRef} className="hover:bg-accent relative align-top">
      <TableCell className="max-w-64 whitespace-normal">
        <Link
          href={`/cases/${row.caseId}`}
          className="font-semibold after:absolute after:inset-0 after:content-[''] focus-visible:underline"
        >
          {v.customer}
        </Link>
        {v.person && (
          <span className="block text-xs">
            {t('contactPerson', { name: v.person })}
          </span>
        )}
        {(row.refNumber || row.caseNumber || row.submissionRef) && (
          <span className="text-muted-foreground block text-xs">
            <CaseRefTag refNumber={row.refNumber} />
            {[row.caseNumber, row.submissionRef].filter(Boolean).join(' · ')}
          </span>
        )}
        <span className="mt-1 block">
          <Flags row={row} />
        </span>
      </TableCell>
      <TableCell className="max-w-56 whitespace-normal">
        <span className="block">{v.bank}</span>
        {v.product && (
          <span className="text-muted-foreground block text-xs">
            {v.product}
          </span>
        )}
      </TableCell>
      <TableCell className="whitespace-normal">
        <Chips row={row} now={now} />
      </TableCell>
      <TableCell className="text-xs whitespace-normal">
        <span className="block">{t('agentLabel', { name: v.agent })}</span>
        {v.coordinator && (
          <span className="text-muted-foreground block">
            {t('coordinatorLabel', { name: v.coordinator })}
          </span>
        )}
      </TableCell>
      <TableCell className="text-muted-foreground text-xs whitespace-normal">
        {v.lastActivity ?? '—'}
      </TableCell>
      <TableCell className="text-xs">
        {v.due ?? (
          <span className="text-muted-foreground" title={t('noDue')}>
            <span aria-hidden>—</span>
            <span className="sr-only">{t('noDue')}</span>
          </span>
        )}
      </TableCell>
    </TableRow>
  );
}

function CaseCard({
  row,
  now,
  nameOf,
}: {
  row: InboxRow;
  now: Date;
  nameOf: NameOf;
}) {
  const t = useTranslations('Cases');
  const v = useRowView(row, now, nameOf);
  const itemRef = useRef<HTMLLIElement>(null);
  useCaseRowMenu(itemRef, row);
  return (
    <li ref={itemRef}>
      <Link
        href={`/cases/${row.caseId}`}
        className="border-border bg-card hover:bg-accent block space-y-2 rounded-xl border p-3 transition-colors"
      >
        <span className="flex items-start justify-between gap-2">
          <span className="min-w-0">
            <span className="block truncate font-semibold">{v.customer}</span>
            {v.person && (
              <span className="block truncate text-xs">
                {t('contactPerson', { name: v.person })}
              </span>
            )}
            {(row.refNumber || row.caseNumber || row.submissionRef) && (
              <span className="text-muted-foreground block truncate text-xs">
                <CaseRefTag refNumber={row.refNumber} />
                {[row.caseNumber, row.submissionRef]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </span>
          {v.due && (
            <span className="text-muted-foreground shrink-0 text-xs">
              {t('dueOn', { date: v.due })}
            </span>
          )}
        </span>
        <span className="text-muted-foreground block truncate text-sm">
          {[v.bank, v.product].filter(Boolean).join(' · ')}
        </span>
        <Chips row={row} now={now} />
        <Flags row={row} />
        <span className="text-muted-foreground block text-xs">
          {t('agentLabel', { name: v.agent })}
          {v.coordinator &&
            ` · ${t('coordinatorLabel', { name: v.coordinator })}`}
        </span>
        {v.lastActivity && (
          <span className="text-muted-foreground block text-xs">
            {v.lastActivity}
          </span>
        )}
      </Link>
    </li>
  );
}
