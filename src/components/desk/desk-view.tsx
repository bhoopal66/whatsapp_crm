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
import { useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Card, CardContent } from '@/components/ui/card';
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
import { canLeadTeam } from '@/lib/auth/roles';
import { formatAge } from '@/lib/desk/intake-form';
import {
  DEFAULT_DESK_TAB,
  badgeText,
  deskTabsFor,
  legacyDeskRedirect,
  resolveDeskTab,
} from '@/lib/desk/tabs';
import type { UploadPrefill } from '@/lib/desk/upload-flow';
import type { DeskBank, OverviewRow } from '@/lib/desk/store';

import { CompaniesTab } from './companies-tab';
import { CoverCard } from './cover-card';
import { MyUploads } from './my-uploads';
import { TrayTab } from './tray-tab';
import { parsePrecision, precisionSummary } from '@/lib/desk/judge-ui';
import { DeskStrip } from './desk-strip';
import { SortingQueue } from './sorting-queue';
import { UploadFlow } from './upload-flow';
import { deskApi } from './desk-api';
import { useDocTypes } from './use-doc-types';

export function DeskView() {
  const t = useTranslations('Desk');
  const tTabs = useTranslations('DeskTabs');
  const { accountRole, accountId } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  // Registers the workspace's document labels for every tab below.
  useDocTypes();
  const [banks, setBanks] = useState<DeskBank[]>([]);
  // A rejected upload sends its case to the Upload flow (My uploads).
  const [prefill, setPrefill] = useState<{
    nonce: number;
    value: UploadPrefill | null;
  } | null>(null);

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
  useEffect(() => {
    if (legacy) router.replace(legacy);
  }, [legacy, router]);
  const changeTab = (next: unknown) => {
    const to = resolveDeskTab(String(next), isLead);
    const url = new URL(window.location.href);
    if (to === DEFAULT_DESK_TAB) url.searchParams.delete('tab');
    else url.searchParams.set('tab', to);
    router.replace(`${url.pathname}${url.search}`, { scroll: false });
  };

  // Counts for the Sorting queue and Tray badges: the desk worklist is one
  // cheap call, re-read when the tab changes (a sort or filing just moved
  // them). A person with no queue simply has a count of 0.
  const [counts, setCounts] = useState<{
    queue: number;
    tray: number;
    queueOldest: number | null;
  } | null>(null);
  useEffect(() => {
    let live = true;
    void deskApi.worklist().then((r) => {
      if (live && r.ok)
        setCounts({
          queue: r.data.queue.count,
          tray: r.data.tray.count,
          queueOldest: r.data.queue.oldestSeconds,
        });
    });
    return () => {
      live = false;
    };
  }, [tab, accountId]);

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 p-4 sm:p-6">
      <p className="text-muted-foreground text-sm">{t('subtitle')}</p>
      <DeskStrip
        waiting={counts?.queue ?? 0}
        oldestSeconds={counts?.queueOldest ?? null}
      />
      <Tabs value={tab} onValueChange={changeTab}>
        <div className="-mx-1 overflow-x-auto px-1 pb-1">
          <TabsList aria-label={t('title')}>
            {tabs.map((id) => {
              const count =
                id === 'queue' || id === 'tray' ? (counts?.[id] ?? 0) : 0;
              const badge = badgeText(count);
              return (
                <TabsTrigger key={id} value={id} className="flex-none">
                  {t(`tabs.${id}`)}
                  {badge && (
                    <span className="bg-warning-soft text-warning ml-1.5 rounded-full px-1.5 text-xs font-semibold">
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
        <UploadFlow
          key={prefill?.nonce ?? 0}
          banks={banks}
          prefill={prefill?.value ?? null}
        />
      )}
      {tab === 'mine' && (
        <MyUploads
          banks={banks}
          onUploadNew={(value) => {
            setPrefill({ nonce: Date.now(), value });
            changeTab('upload');
          }}
        />
      )}
      {tab === 'queue' && <SortingQueue banks={banks} />}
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

// ---------- Overview ----------

function OverviewTab() {
  const t = useTranslations('Desk');
  const [rows, setRows] = useState<OverviewRow[] | null>(null);
  const tj = useTranslations('DeskSuggest');
  const [jev, setJev] = useState<{
    mode: 'off' | 'shadow' | 'live';
    percent: number | null;
    demoted: number;
  } | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [sr, pr] = await Promise.all([
          fetch('/api/desk/judge/settings', { cache: 'no-store' }),
          fetch('/api/desk/judge/precision?days=7', { cache: 'no-store' }),
        ]);
        if (!sr.ok) return;
        const st = (await sr.json()) as {
          settings?: { enabled?: boolean; mode?: string };
          configured?: boolean;
        };
        const mode =
          !st.configured || !st.settings?.enabled
            ? 'off'
            : st.settings.mode === 'live'
              ? 'live'
              : 'shadow';
        const sum = pr.ok
          ? precisionSummary(parsePrecision(await pr.json()))
          : { percent: null, demoted: 0 };
        if (live) setJev({ mode, percent: sum.percent, demoted: sum.demoted });
      } catch {
        /* the line is optional */
      }
    })();
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    void deskApi.overview().then((r) => {
      if (r.ok) setRows(r.data);
      else toast.error(r.error);
    });
  }, []);
  if (rows === null)
    return <p className="text-muted-foreground text-sm">{t('loading')}</p>;
  const alertClass: Record<OverviewRow['alert'], string> = {
    none: 'text-muted-foreground',
    second: 'text-warning',
    lead: 'text-destructive',
    no_coordinator: 'text-destructive',
  };
  return (
    <Card>
      <CardContent className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('overview.bank')}</TableHead>
              <TableHead>{t('overview.holders')}</TableHead>
              <TableHead>{t('overview.toSort')}</TableHead>
              <TableHead>{t('overview.oldest')}</TableHead>
              <TableHead>{t('overview.alert')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.bankCode ?? '-'}>
                <TableCell>
                  {r.bankName ?? t('noBankQueue')}
                  {r.shortCode ? ` (${r.shortCode})` : ''}
                </TableCell>
                <TableCell>{r.bankCode === null ? '—' : r.holders}</TableCell>
                <TableCell>{r.toSort}</TableCell>
                <TableCell>{formatAge(r.oldestAgeSeconds)}</TableCell>
                <TableCell className={alertClass[r.alert]}>
                  {t(`overview.alerts.${r.alert}`)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {jev && (
          <p className="text-muted-foreground mt-3 text-sm">
            {tj(`overview.${jev.mode}`)}
            {jev.percent !== null
              ? ` · ${tj('overview.precision', { percent: jev.percent })}`
              : ''}
            {jev.demoted > 0
              ? ` · ${tj('overview.demoted', { count: jev.demoted })}`
              : ''}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
