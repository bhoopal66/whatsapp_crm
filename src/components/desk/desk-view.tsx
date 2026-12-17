'use client';

/**
 * The case desk screen (migration 220, package 035c): Upload, My
 * uploads, the Sorting queue (bank holders, team leaders and up), the
 * Tray, Companies and the Overview (team leaders and up). The admin
 * settings (desk codes, routing, digest, bank roles) are in Settings ->
 * Case desk.
 *
 * Misfiling guards from the package's UI rules: no case is pre-selected
 * when sorting; the case's number, bank and company are on screen before
 * filing; a company-name mismatch needs a typed confirmation. Every
 * permission is the server's; tabs a person cannot use only hide.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  CircleCheck,
  Clock,
  Copy,
  type LucideIcon,
  Search,
  Upload,
  XCircle,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings, canLeadTeam } from '@/lib/auth/roles';
import { docTypeLabel } from '@/lib/desk/doc-types';
import { groupByDay, reasonSentence } from '@/lib/desk/friendly';
import { formatAge } from '@/lib/desk/intake-form';
import {
  DESK_TIME_ZONE,
  MINE_FILTERS,
  PREFILL_PARAMS,
  countMine,
  dayHeading,
  duplicateLine,
  matchesFilter,
  mineAction,
  mineEmpty,
  mineSummary,
  searchMine,
  statusKey,
  timeText,
  uploadAgainHref,
  uploadPrefill,
  type MineEmpty,
  type MineFilter,
} from '@/lib/desk/my-uploads';
import {
  DEFAULT_DESK_TAB,
  badgeText,
  deskTabHref,
  deskTabsFor,
  legacyDeskRedirect,
  resolveDeskTab,
} from '@/lib/desk/tabs';
import { nameLabel } from '@/lib/members/person-label';
import type { DeskBank, ItemState, MyItem } from '@/lib/desk/store';
import type { LeadOverviewRow, LeadStatus } from '@/lib/desk/ready';

import { CompaniesTab } from './companies-tab';
import { CoverCard, MyLeaveCard } from './cover-card';
import { QueueTab } from './queue-tab';
import { TrayTab } from './tray-tab';
import { UploadTab } from './upload-tab';
import { deskApi } from './desk-api';
import { JevOverviewLine, useJevOverview } from './jev-overview-line';
import { LoadFailed } from './load-failed';
import { useDocTypes } from './use-doc-types';
import { TagFields, draftToTags, type TagDraft } from './tag-fields';

const STATE_CLASS: Record<ItemState, string> = {
  filed: 'bg-success-soft text-success',
  untagged: 'bg-warning-soft text-warning',
  rejected: 'bg-destructive-soft text-destructive',
  duplicate: 'bg-info-soft text-info',
};

export function DeskView() {
  const t = useTranslations('Desk');
  const tTabs = useTranslations('DeskTabs');
  const { accountRole, accountId } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  // Registers the workspace's document labels for every tab below.
  useDocTypes();
  const [banks, setBanks] = useState<DeskBank[]>([]);

  const loadBanks = useCallback(
    () =>
      deskApi.banks().then((r) => {
        if (r.ok) setBanks(r.data);
      }),
    []
  );
  useEffect(() => {
    void loadBanks();
  }, [loadBanks, accountId]);

  const isLead = accountRole ? canLeadTeam(accountRole) : false;
  const tabs = deskTabsFor(isLead);
  // The open tab lives in the link (`?tab=`), so a reload, a shared link
  // and the worklist card land on the same tab. Unknown values fall back.
  const rawTab = searchParams.get('tab');
  const tab = resolveDeskTab(rawTab, isLead);
  const legacy = legacyDeskRedirect(rawTab);
  const prefill = uploadPrefill(searchParams);
  useEffect(() => {
    if (legacy) router.replace(legacy);
  }, [legacy, router]);
  const changeTab = (next: unknown) => {
    const to = resolveDeskTab(String(next), isLead);
    const url = new URL(window.location.href);
    // An "Upload a new file" prefill belongs to the visit that opened it.
    for (const p of PREFILL_PARAMS) url.searchParams.delete(p);
    if (to === DEFAULT_DESK_TAB) url.searchParams.delete('tab');
    else url.searchParams.set('tab', to);
    router.replace(`${url.pathname}${url.search}`, { scroll: false });
  };

  // Counts for the Sorting queue and Tray badges: the desk worklist is one
  // cheap call, re-read when the tab changes (a sort or filing just moved
  // them). A person with no queue simply has a count of 0.
  const [counts, setCounts] = useState<{ queue: number; tray: number } | null>(
    null
  );
  useEffect(() => {
    let live = true;
    void deskApi.worklist().then((r) => {
      if (live && r.ok)
        setCounts({ queue: r.data.queue.count, tray: r.data.tray.count });
    });
    return () => {
      live = false;
    };
  }, [tab, accountId]);

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 p-4 sm:p-6">
      <p className="text-muted-foreground text-sm">{t('subtitle')}</p>
      <Tabs value={tab} onValueChange={changeTab}>
        <div className="relative -mx-1 overflow-x-auto px-1 pb-1">
          <TabsList aria-label={t('title')}>
            {tabs.map((id) => {
              const count =
                id === 'queue' || id === 'tray' ? (counts?.[id] ?? 0) : 0;
              const badge = badgeText(count);
              return (
                <TabsTrigger key={id} value={id} className="flex-none">
                  {t(`tabs.${id}`)}
                  {badge && (
                    <span className="bg-warning-soft text-warning ms-1.5 rounded-full px-1.5 text-xs font-semibold">
                      {badge}
                      <span className="sr-only">
                        {' '}
                        {tTabs('waiting', { count })}
                      </span>
                    </span>
                  )}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>
      </Tabs>
      {tab === 'upload' && (
        <UploadTab
          key={prefill ? `${prefill.kind}|${prefill.caseRef}` : ''}
          banks={banks}
          initial={prefill}
        />
      )}
      {tab === 'mine' && (
        <div className="space-y-4">
          <MineTab banks={banks} />
          <MyLeaveCard key={accountId ?? ''} />
        </div>
      )}
      {tab === 'queue' && <QueueTab banks={banks} />}
      {tab === 'tray' && <TrayTab key={accountId ?? ''} isLead={isLead} />}
      {/* Keyed by workspace: a switch never shows the last one's companies. */}
      {tab === 'companies' && <CompaniesTab key={accountId ?? ''} />}
      {tab === 'overview' && (
        <div className="space-y-4">
          <OverviewTab />
          <CoverCard key={accountId ?? ''} />
        </div>
      )}
    </div>
  );
}

function bankName(banks: readonly DeskBank[], code: string | null) {
  if (code === null) return null;
  return banks.find((b) => b.bankCode === code)?.bankName ?? code;
}

// ---------- My uploads ----------

const STATE_ICON: Record<ItemState, LucideIcon> = {
  filed: CircleCheck,
  untagged: Clock,
  rejected: XCircle,
  duplicate: Copy,
};

function MineTab({ banks }: { banks: readonly DeskBank[] }) {
  const tu = useTranslations('DeskFriendly');
  const locale = useLocale();
  const { user } = useAuth();
  const [items, setItems] = useState<MyItem[] | null>(null);
  const [now, setNow] = useState<Date | null>(null);
  const [filter, setFilter] = useState<MineFilter>('all');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(
    () =>
      deskApi.mine().then((r) => {
        if (r.ok) {
          setItems(r.data);
          // "Today" is the day the list was read on.
          setNow(new Date());
          setFailed(false);
        } else {
          setFailed(true);
          toast.error(r.error);
        }
      }),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(() => countMine(items ?? []), [items]);
  const shown = useMemo(
    () =>
      searchMine(
        (items ?? []).filter((i) => matchesFilter(i, filter)),
        query,
        docTypeLabel
      ),
    [items, filter, query]
  );
  const groups = useMemo(
    () => (now ? groupByDay(shown, now, DESK_TIME_ZONE) : []),
    [shown, now]
  );

  if (items === null)
    return failed ? (
      <LoadFailed title={tu('mine.loadFailed')} onRetry={load} />
    ) : (
      <p role="status" className="text-muted-foreground text-sm">
        {tu('mine.loading')}
      </p>
    );

  const summary = mineSummary(items, now ?? new Date(0));
  const empty = mineEmpty({
    total: items.length,
    shown: shown.length,
    filter,
    query,
  });
  const clear = () => {
    setQuery('');
    setFilter('all');
  };

  return (
    <div className="space-y-4">
      {failed && <LoadFailed title={tu('mine.loadFailed')} onRetry={load} />}
      {items.length > 0 && (
        <>
          <p className="text-sm font-medium">
            {tu(summary.key, summary.values)}
          </p>
          <div
            role="group"
            aria-label={tu('mine.filtersLabel')}
            className="flex flex-wrap gap-2"
          >
            {MINE_FILTERS.map((f) => (
              <Button
                key={f}
                size="sm"
                className="min-h-11 sm:min-h-8"
                variant={filter === f ? 'default' : 'outline'}
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
              >
                {tu(`mine.filter.${f}`)}
                {/* Set back only on an unselected filter: at 80% the count
                    on the selected (filled) one fell to 3.8:1 in light mode,
                    below the 4.5:1 rule. */}
                <span
                  className={
                    filter === f
                      ? 'ms-1 tabular-nums'
                      : 'ms-1 tabular-nums opacity-80'
                  }
                >
                  {counts[f]}
                </span>
              </Button>
            ))}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="desk-mine-search">{tu('mine.searchLabel')}</Label>
            <div className="relative">
              <Search
                aria-hidden
                className="text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2"
              />
              <Input
                id="desk-mine-search"
                type="search"
                className="h-11 ps-9 sm:h-9"
                value={query}
                autoComplete="off"
                placeholder={tu('mine.searchPlaceholder')}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>
        </>
      )}

      {empty && (
        <MineEmptyState
          kind={empty}
          onClear={clear}
          onShowAll={() => setFilter('all')}
        />
      )}

      {groups.map((g) => {
        const heading = dayHeading(g, locale);
        return (
          <section key={g.day || 'unknown'} className="space-y-2">
            <h2 className="text-muted-foreground text-sm font-semibold">
              {tu(heading.key, heading.values)}
            </h2>
            {g.items.map((i) => (
              <MineRow
                key={i.itemId}
                item={i}
                banks={banks}
                myUserId={user?.id ?? null}
                editing={editing === i.itemId}
                onEdit={() => setEditing(i.itemId)}
                onDone={() => {
                  setEditing(null);
                  void load();
                }}
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function MineRow({
  item: i,
  banks,
  myUserId,
  editing,
  onEdit,
  onDone,
}: {
  item: MyItem;
  banks: readonly DeskBank[];
  myUserId: string | null;
  editing: boolean;
  onEdit: () => void;
  onDone: () => void;
}) {
  const t = useTranslations('Desk');
  const tu = useTranslations('DeskFriendly');
  const locale = useLocale();
  const Icon = STATE_ICON[i.state];
  const reason = i.state === 'untagged' ? reasonSentence(i.queueReason) : null;
  const queueBank =
    i.state === 'untagged' ? bankName(banks, i.queueBankCode) : null;
  const dup = duplicateLine(i, myUserId);
  const action = mineAction(i);
  const what = i.docKey
    ? docTypeLabel(i.docKey)
    : i.kind
      ? t(`kind.${i.kind}`)
      : null;
  const time = timeText(i.receivedAt, locale);

  return (
    <Card>
      <CardContent className="space-y-2 py-3 text-sm">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <p className="font-medium">
              {i.caseNumber && i.caseId ? (
                <Link
                  className="focus-visible:ring-ring/50 rounded-sm font-mono underline outline-none focus-visible:ring-3"
                  href={`/cases/${i.caseId}`}
                >
                  {i.caseNumber}
                </Link>
              ) : (
                <span className="text-muted-foreground">
                  {tu('mine.noCase')}
                </span>
              )}
              {i.companyName && (
                <span className="text-muted-foreground font-normal">
                  {' · '}
                  {i.companyName}
                </span>
              )}
            </p>
            {what && <p>{what}</p>}
            {i.originalName && (
              <p className="text-muted-foreground truncate text-xs">
                {i.originalName}
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <Badge className={STATE_CLASS[i.state]}>
              <Icon aria-hidden />
              {tu(statusKey(i.state))}
            </Badge>
            {time && (
              <time
                dateTime={i.receivedAt}
                className="text-muted-foreground text-xs tabular-nums"
              >
                {time}
              </time>
            )}
          </div>
        </div>
        {reason && (
          <p className="text-muted-foreground">
            {tu(reason.key, reason.values)}
            {queueBank && ` ${tu('mine.inQueue', { bank: queueBank })}`}
          </p>
        )}
        {i.state === 'rejected' && i.rejectReason && (
          <p className="text-destructive">
            {t('rejectedBecause', { reason: i.rejectReason })}
          </p>
        )}
        {dup && <p className="text-muted-foreground">{tu(dup.key)}</p>}
        {action === 'fix' &&
          (editing ? (
            <RetagForm item={i} banks={banks} onDone={onDone} />
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="min-h-11 sm:min-h-8"
              onClick={onEdit}
            >
              {t('actions.fixTags')}
            </Button>
          ))}
        {action === 'uploadAgain' && (
          <Button
            size="sm"
            variant="outline"
            className="min-h-11 sm:min-h-8"
            nativeButton={false}
            render={<Link href={uploadAgainHref(i)} />}
          >
            <Upload aria-hidden className="size-4" />
            {tu('mine.actions.uploadAgain')}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function MineEmptyState({
  kind,
  onClear,
  onShowAll,
}: {
  kind: MineEmpty;
  onClear: () => void;
  onShowAll: () => void;
}) {
  const tu = useTranslations('DeskFriendly');
  const cls = 'min-h-11 sm:min-h-9';
  return (
    <div className="bg-card-2 space-y-2 rounded-lg border border-dashed p-6 text-center">
      <p className="font-medium">{tu(`mine.empty.${kind}`)}</p>
      <p className="text-muted-foreground text-sm">
        {tu(`mine.empty.${kind}Help`)}
      </p>
      {kind === 'none' && (
        <Button
          className={cls}
          nativeButton={false}
          render={<Link href={deskTabHref('upload')} />}
        >
          {tu('mine.actions.uploadFirst')}
        </Button>
      )}
      {kind === 'noMatch' && (
        <Button variant="outline" className={cls} onClick={onClear}>
          {tu('mine.actions.clear')}
        </Button>
      )}
      {kind === 'allFiled' && (
        <Button variant="outline" className={cls} onClick={onShowAll}>
          {tu('mine.actions.showAll')}
        </Button>
      )}
    </div>
  );
}

function RetagForm({
  item,
  banks,
  onDone,
}: {
  item: MyItem;
  banks: readonly DeskBank[];
  onDone: () => void;
}) {
  const t = useTranslations('Desk');
  const [draft, setDraft] = useState<TagDraft>({
    kind: item.kind ?? '',
    bankCode: item.bankCode ?? '',
    caseRef: item.caseRef ?? '',
    companyName: item.companyName ?? '',
    tradeLicence: item.tradeLicence ?? '',
    product: item.product ?? '',
    contact: item.contactId
      ? { id: item.contactId, name: null, phone: '' }
      : null,
    docKey: item.docKey ?? '',
    note: item.note ?? '',
  });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const r = await deskApi.retag(item.itemId, draftToTags(draft));
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success(t(`state.${r.data.state}`));
    onDone();
  };
  return (
    <div className="space-y-3 border-t pt-3">
      <TagFields draft={draft} onChange={setDraft} banks={banks} />
      <Button size="sm" onClick={save} disabled={busy}>
        {t('actions.saveTags')}
      </Button>
    </div>
  );
}

// ---------- Overview ----------

function OverviewTab() {
  const locale = useLocale();
  const t = useTranslations('Desk');
  const tc = useTranslations('Cases');
  const { accountRole } = useAuth();
  // Read beside the table, never in its way (design 8.7).
  const jev = useJevOverview();
  const [rows, setRows] = useState<LeadOverviewRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    () =>
      deskApi.overview().then((r) => {
        if (r.ok) {
          setRows(r.data);
          setFailed(false);
        } else {
          setFailed(true);
          toast.error(r.error);
        }
      }),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);
  if (rows === null)
    return failed ? (
      <LoadFailed onRetry={load} />
    ) : (
      <p className="text-muted-foreground text-sm">{t('loading')}</p>
    );
  const statusClass: Record<LeadStatus, string> = {
    none: 'text-muted-foreground',
    no_second: 'text-warning',
    second: 'text-warning',
    lead: 'text-destructive',
    no_coordinator: 'text-destructive',
  };
  // 366's columns; before 366 is applied the tab shows 220's alone.
  const extra = rows.some((r) => r.extra !== null);
  const words = { hidden: tc('unknownPerson'), nobody: '—' };
  const names = (r: LeadOverviewRow) =>
    r.extra
      ? `${nameLabel(r.extra.primaryName, words)} / ${nameLabel(r.extra.secondName, words)}`
      : String(r.holders);
  const bankName = new Map(
    rows.flatMap((r) =>
      r.bankCode === null ? [] : [[r.bankCode, r.bankName ?? r.bankCode]]
    )
  );
  return (
    <Card>
      <CardContent className="relative overflow-x-auto">
        {failed && <LoadFailed onRetry={load} />}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('overview.bank')}</TableHead>
              <TableHead>{t('overview.holders')}</TableHead>
              <TableHead>{t('overview.toSort')}</TableHead>
              <TableHead>{t('overview.oldest')}</TableHead>
              {extra && <TableHead>{t('overview.toVerify')}</TableHead>}
              {extra && <TableHead>{t('overview.ready')}</TableHead>}
              <TableHead>{t('overview.alert')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.bankCode ?? '-'}>
                <TableCell>
                  {r.bankName ?? r.bankCode ?? t('noBankQueue')}
                  {r.shortCode ? ` (${r.shortCode})` : ''}
                </TableCell>
                <TableCell>{r.bankCode === null ? '—' : names(r)}</TableCell>
                <TableCell>{r.toSort}</TableCell>
                <TableCell>{formatAge(r.oldestAgeSeconds, locale)}</TableCell>
                {extra && (
                  <TableCell>
                    {r.bankCode === null ? '—' : (r.extra?.toVerify ?? 0)}
                  </TableCell>
                )}
                {extra && (
                  <TableCell>
                    {r.bankCode === null ? '—' : (r.extra?.ready ?? 0)}
                  </TableCell>
                )}
                <TableCell className={statusClass[r.status]}>
                  {t(`overview.alerts.${r.status}`)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <JevOverviewLine
          {...jev}
          nameOf={(code) => bankName.get(code) ?? code}
          canTurnOff={!!accountRole && canEditSettings(accountRole)}
        />
      </CardContent>
    </Card>
  );
}
