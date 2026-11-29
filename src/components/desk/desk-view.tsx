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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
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
import { canLeadTeam } from '@/lib/auth/roles';
import { uploadBlock } from '@/lib/desk/form-hints';
import { formatAge, newIdemKey, queueReasonKey } from '@/lib/desk/intake-form';
import {
  DEFAULT_DESK_TAB,
  badgeText,
  deskTabsFor,
  legacyDeskRedirect,
  resolveDeskTab,
} from '@/lib/desk/tabs';
import type {
  DeskBank,
  ItemResult,
  ItemState,
  MyItem,
  OverviewRow,
} from '@/lib/desk/store';

import { CompaniesTab } from './companies-tab';
import { CoverCard } from './cover-card';
import { SortingQueue } from './sorting-queue';
import { TrayTab } from './tray-tab';
import { deskApi } from './desk-api';
import { DeskFilePicker } from './desk-file-picker';
import { DisabledHint } from './disabled-hint';
import { useDocTypes } from './use-doc-types';
import {
  EMPTY_DRAFT,
  TagFields,
  draftToTags,
  type TagDraft,
} from './tag-fields';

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
      {tab === 'upload' && <UploadTab banks={banks} />}
      {tab === 'mine' && <MineTab banks={banks} />}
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

function bankName(banks: readonly DeskBank[], code: string | null) {
  if (code === null) return null;
  return banks.find((b) => b.bankCode === code)?.bankName ?? code;
}

function ResultLine({ item }: { item: ItemResult }) {
  const t = useTranslations('Desk');
  const reason = queueReasonKey(item.queueReason);
  return (
    <div className="bg-card-2 rounded-md p-3 text-sm" role="status">
      <Badge className={STATE_CLASS[item.state]}>
        {t(`state.${item.state}`)}
      </Badge>{' '}
      {item.caseNumber && (
        <span>
          {t('result.case')}{' '}
          <Link className="font-mono underline" href={`/cases/${item.caseId}`}>
            {item.caseNumber}
          </Link>
          {item.captionCode && (
            <>
              {' · '}
              {t('result.code')}{' '}
              <span className="font-mono font-semibold">
                {item.captionCode}
              </span>
            </>
          )}
        </span>
      )}
      {reason && (
        <span className="text-muted-foreground"> {t(`reason.${reason}`)}</span>
      )}
      {item.replayed && (
        <span className="text-muted-foreground"> {t('result.replayed')}</span>
      )}
    </div>
  );
}

// ---------- Upload ----------

function UploadTab({ banks }: { banks: readonly DeskBank[] }) {
  const t = useTranslations('Desk');
  const tf = useTranslations('DeskForms');
  const [draft, setDraft] = useState<TagDraft>(EMPTY_DRAFT);
  const [caption, setCaption] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<ItemResult | null>(null);
  // One key per upload attempt, reused on retry, so a resend after a
  // timeout returns the first result instead of a second item.
  const idem = useRef(newIdemKey());
  const blocked = uploadBlock({ kind: draft.kind, hasFile: file !== null });

  const submit = async () => {
    setBusy(true);
    const form = new FormData();
    form.set('idemKey', idem.current);
    if (caption.trim()) form.set('caption', caption.trim());
    for (const [k, v] of Object.entries(draftToTags(draft)))
      if (v !== null) form.set(k, v);
    if (file) form.set('file', file);
    const r = await deskApi.submit(form);
    setBusy(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    setLast(r.data);
    idem.current = newIdemKey();
    setDraft(EMPTY_DRAFT);
    setCaption('');
    setFile(null);
  };

  return (
    <Card>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="desk-file">{t('fields.file')}</Label>
          <DeskFilePicker
            id="desk-file"
            file={file}
            accept="application/pdf,image/jpeg,image/png"
            onChange={(f) => {
              setFile(f);
              idem.current = newIdemKey();
            }}
          />
          <p className="text-muted-foreground text-xs">
            {t('fields.fileHint')}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="desk-caption">{t('fields.caption')}</Label>
          <Input
            id="desk-caption"
            value={caption}
            placeholder="4271RAKD ejari · NEW RAK Kite Trading 123456"
            onChange={(e) => setCaption(e.target.value)}
          />
          <p className="text-muted-foreground text-xs">
            {t('fields.captionHint')}
          </p>
        </div>
        <TagFields draft={draft} onChange={setDraft} banks={banks} />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={submit}
            disabled={busy || blocked !== null}
            aria-describedby={blocked ? 'desk-upload-why' : undefined}
          >
            {busy ? t('actions.uploading') : t('actions.upload')}
          </Button>
          {blocked && (
            <DisabledHint id="desk-upload-why">
              {tf(`why.upload.${blocked}`)}
            </DisabledHint>
          )}
        </div>
        {last && <ResultLine item={last} />}
      </CardContent>
    </Card>
  );
}

// ---------- My uploads ----------

type MineFilter = 'all' | ItemState;

function MineTab({ banks }: { banks: readonly DeskBank[] }) {
  const t = useTranslations('Desk');
  const [items, setItems] = useState<MyItem[] | null>(null);
  const [filter, setFilter] = useState<MineFilter>('all');
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(
    () =>
      deskApi.mine().then((r) => {
        if (r.ok) setItems(r.data);
        else toast.error(r.error);
      }),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);

  const shown = useMemo(
    () => (items ?? []).filter((i) => filter === 'all' || i.state === filter),
    [items, filter]
  );
  const filters: MineFilter[] = [
    'all',
    'untagged',
    'filed',
    'duplicate',
    'rejected',
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {filters.map((f) => (
          <Button
            key={f}
            size="sm"
            variant={filter === f ? 'default' : 'outline'}
            onClick={() => setFilter(f)}
          >
            {f === 'all' ? t('filters.all') : t(`state.${f}`)}
          </Button>
        ))}
      </div>
      {items === null ? (
        <p className="text-muted-foreground text-sm">{t('loading')}</p>
      ) : shown.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('empty.mine')}</p>
      ) : (
        <div className="space-y-2">
          {shown.map((i) => (
            <Card key={i.itemId}>
              <CardContent className="space-y-2 py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge className={STATE_CLASS[i.state]}>
                    {t(`state.${i.state}`)}
                  </Badge>
                  <span className="text-muted-foreground">
                    {new Date(i.receivedAt).toLocaleString()}
                  </span>
                  {i.kind && <span>{t(`kind.${i.kind}`)}</span>}
                  {i.originalName && (
                    <span className="truncate">{i.originalName}</span>
                  )}
                  {i.caseNumber && (
                    <Link
                      className="font-mono underline"
                      href={`/cases/${i.caseId}`}
                    >
                      {i.caseNumber}
                    </Link>
                  )}
                </div>
                {i.state === 'untagged' && i.queueReason && (
                  <p className="text-muted-foreground">
                    {t(`reason.${queueReasonKey(i.queueReason)!}`)}
                    {i.queueBankCode &&
                      ` · ${t('queueOf', { bank: bankName(banks, i.queueBankCode)! })}`}
                  </p>
                )}
                {i.state === 'rejected' && i.rejectReason && (
                  <p className="text-destructive">
                    {t('rejectedBecause', { reason: i.rejectReason })}
                  </p>
                )}
                {i.state === 'untagged' &&
                  (editing === i.itemId ? (
                    <RetagForm
                      item={i}
                      banks={banks}
                      onDone={() => {
                        setEditing(null);
                        void load();
                      }}
                    />
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setEditing(i.itemId)}
                    >
                      {t('actions.fixTags')}
                    </Button>
                  ))}
              </CardContent>
            </Card>
          ))}
        </div>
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
  const t = useTranslations('Desk');
  const [rows, setRows] = useState<OverviewRow[] | null>(null);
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
      </CardContent>
    </Card>
  );
}
