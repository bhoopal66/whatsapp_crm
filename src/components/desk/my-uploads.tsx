'use client';

/**
 * My uploads (release 036): what happened to each thing the person
 * uploaded. A summary line, filter chips with counts, a search, day
 * headings (Dubai days), and one action per row: "Add tag" on a waiting
 * upload, "Upload a new file" on a rejected one (the Upload flow opens
 * with its case filled in). Status is an icon and a word, never colour
 * alone. The logic is in `lib/desk/my-uploads.ts`.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  CircleCheck,
  CircleX,
  Clock,
  Copy,
  Inbox,
  Loader2,
  Search,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { EmptyState } from '@/components/dashboard/empty-state';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { docTypeLabel } from '@/lib/desk/doc-types';
import { queueReasonKey } from '@/lib/desk/intake-form';
import {
  DESK_TIME_ZONE,
  MINE_FILTERS,
  filterCounts,
  groupByDay,
  needsAttention,
  prefillFromItem,
  rowAction,
  uploadsToday,
  visibleItems,
  type MineFilter,
} from '@/lib/desk/my-uploads';
import type { DeskBank, ItemState, MyItem } from '@/lib/desk/store';
import type { UploadPrefill } from '@/lib/desk/upload-flow';

import { deskApi } from './desk-api';
import {
  EMPTY_DRAFT,
  TagFields,
  draftToTags,
  type TagDraft,
} from './tag-fields';

const STATE_ICON: Record<ItemState, LucideIcon> = {
  filed: CircleCheck,
  untagged: Clock,
  rejected: CircleX,
  duplicate: Copy,
};
const STATE_TONE: Record<ItemState, string> = {
  filed: 'text-success',
  untagged: 'text-warning',
  rejected: 'text-destructive',
  duplicate: 'text-info',
};

export function MyUploads({
  banks,
  onUploadNew,
}: {
  banks: readonly DeskBank[];
  onUploadNew: (prefill: UploadPrefill | null) => void;
}) {
  const t = useTranslations('DeskMine');
  const [items, setItems] = useState<MyItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<MineFilter>('all');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await deskApi.mine();
    if (r.ok) {
      setItems(r.data);
      setError(null);
    } else setError(r.error);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // "Today" is read once per load of the list, not on every keystroke.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const now = useMemo(() => new Date(), [items]);
  const counts = useMemo(() => filterCounts(items ?? []), [items]);
  const shown = useMemo(
    () => visibleItems(items ?? [], filter, query),
    [items, filter, query]
  );
  const groups = useMemo(() => groupByDay(shown, now), [shown, now]);

  if (items === null && error === null)
    return (
      <p
        className="text-muted-foreground flex items-center gap-2 text-sm"
        role="status"
      >
        <Loader2 aria-hidden className="size-4 animate-spin" />
        {t('loading')}
      </p>
    );
  if (items === null)
    return (
      <Card>
        <CardContent className="space-y-3">
          <p
            className="text-destructive flex items-start gap-2 text-sm"
            role="alert"
          >
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            {t('error', { message: error ?? '' })}
          </p>
          <Button type="button" variant="outline" onClick={() => void load()}>
            {t('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  if (items.length === 0)
    return (
      <div className="space-y-3">
        <EmptyState
          icon={Inbox}
          title={t('empty.title')}
          hint={t('empty.hint')}
        />
        <Button type="button" onClick={() => onUploadNew(null)}>
          {t('empty.action')}
        </Button>
      </div>
    );

  const attention = items.filter(needsAttention).length;
  const today = uploadsToday(items, now);

  return (
    <div className="space-y-3">
      <p className="text-sm font-medium" role="status">
        {t('summary', { today, attention })}
      </p>
      <div className="relative">
        <Search
          aria-hidden
          className="text-muted-foreground pointer-events-none absolute top-2.5 left-2.5 size-4"
        />
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('search.placeholder')}
          aria-label={t('search.label')}
          className="pl-8"
          autoComplete="off"
        />
      </div>
      <div
        className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1"
        role="group"
        aria-label={t('filters.label')}
      >
        {MINE_FILTERS.map((f) => (
          <Button
            key={f}
            type="button"
            size="sm"
            variant={filter === f ? 'default' : 'outline'}
            aria-pressed={filter === f}
            className="shrink-0"
            onClick={() => setFilter(f)}
          >
            {t(`filters.${f}`)} ({counts[f]})
          </Button>
        ))}
      </div>

      {groups.length === 0 ? (
        <EmptyState
          icon={Search}
          title={t('noMatch.title')}
          hint={t('noMatch.hint')}
        />
      ) : (
        groups.map((g) => (
          <section key={g.dayKey} className="space-y-2">
            <h3 className="text-muted-foreground text-xs font-semibold uppercase">
              <DayHeading dayKey={g.dayKey} heading={g.heading} />
            </h3>
            <ul className="space-y-2">
              {g.items.map((i) => (
                <li key={i.itemId}>
                  <UploadRow
                    item={i}
                    banks={banks}
                    editing={editing === i.itemId}
                    onEdit={() => setEditing(i.itemId)}
                    onCloseEdit={() => {
                      setEditing(null);
                      void load();
                    }}
                    onUploadNew={() => onUploadNew(prefillFromItem(i))}
                  />
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

function DayHeading({
  dayKey,
  heading,
}: {
  dayKey: string;
  heading: 'today' | 'yesterday' | 'date';
}) {
  const t = useTranslations('DeskMine');
  const locale = useLocale();
  if (heading !== 'date') return <>{t(`day.${heading}`)}</>;
  const [y, m, d] = dayKey.split('-').map(Number);
  // Noon UTC is the same calendar day in Dubai (UTC+4) and in the viewer's
  // formatter pinned to Dubai, so the label never slips a day.
  const date = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return (
    <>
      {new Intl.DateTimeFormat(locale, {
        timeZone: DESK_TIME_ZONE,
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(date)}
    </>
  );
}

function UploadRow({
  item: i,
  banks,
  editing,
  onEdit,
  onCloseEdit,
  onUploadNew,
}: {
  item: MyItem;
  banks: readonly DeskBank[];
  editing: boolean;
  onEdit: () => void;
  onCloseEdit: () => void;
  onUploadNew: () => void;
}) {
  const t = useTranslations('DeskMine');
  const td = useTranslations('Desk');
  const locale = useLocale();
  const Icon = STATE_ICON[i.state];
  const action = rowAction(i);
  const reasonKey = queueReasonKey(i.queueReason);
  const queueBank = i.queueBankCode
    ? (banks.find((b) => b.bankCode === i.queueBankCode)?.bankName ??
      i.queueBankCode)
    : null;
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: DESK_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(i.receivedAt));
  const title =
    i.originalName ?? (i.kind ? td(`kind.${i.kind}`) : t('row.untitled'));
  const detail = [
    i.kind ? td(`kind.${i.kind}`) : null,
    i.docKey ? docTypeLabel(i.docKey) : null,
    i.companyName,
  ].filter((s): s is string => !!s);

  return (
    <Card>
      <CardContent className="space-y-2 py-3 text-sm">
        <div className="flex items-start justify-between gap-2">
          <p className="min-w-0 truncate font-medium" title={title}>
            {title}
          </p>
          <span className="text-muted-foreground shrink-0 text-xs">{time}</span>
        </div>
        <p
          className={`flex items-center gap-1.5 font-medium ${STATE_TONE[i.state]}`}
        >
          <Icon aria-hidden className="size-4 shrink-0" />
          {t(`status.${i.state}`)}
        </p>
        {detail.length > 0 && (
          <p className="text-muted-foreground break-words">
            {detail.join(' · ')}
          </p>
        )}
        {i.caseNumber && (
          <p>
            <Link className="font-mono underline" href={`/cases/${i.caseId}`}>
              {i.caseNumber}
            </Link>
          </p>
        )}
        {i.state === 'untagged' && reasonKey && (
          <p className="text-muted-foreground">
            {td(`reason.${reasonKey}`)}
            {queueBank && ` ${t('row.queueOf', { bank: queueBank })}`}
          </p>
        )}
        {i.state === 'rejected' && (
          <p className="break-words">
            {i.rejectReason
              ? t('row.rejectedBecause', { reason: i.rejectReason })
              : t('row.rejected')}
          </p>
        )}
        {i.state === 'duplicate' && (
          <p className="text-muted-foreground">{t('row.duplicate')}</p>
        )}
        {action === 'addTag' && !editing && (
          <Button
            type="button"
            variant="outline"
            className="h-10 w-full sm:w-auto"
            onClick={onEdit}
          >
            {t('actions.addTag')}
          </Button>
        )}
        {action === 'uploadNew' && (
          <Button
            type="button"
            className="h-10 w-full sm:w-auto"
            onClick={onUploadNew}
          >
            {t('actions.uploadNew')}
          </Button>
        )}
        {action === 'addTag' && editing && (
          <RetagPanel item={i} banks={banks} onDone={onCloseEdit} />
        )}
      </CardContent>
    </Card>
  );
}

function RetagPanel({
  item,
  banks,
  onDone,
}: {
  item: MyItem;
  banks: readonly DeskBank[];
  onDone: () => void;
}) {
  const t = useTranslations('DeskMine');
  const [draft, setDraft] = useState<TagDraft>({
    ...EMPTY_DRAFT,
    kind: item.kind ?? '',
    bankCode: item.bankCode ?? '',
    caseRef: item.caseRef ?? item.caseNumber ?? '',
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
    toast.success(t(`status.${r.data.state}`));
    onDone();
  };
  return (
    <div className="space-y-3 border-t pt-3">
      <TagFields draft={draft} onChange={setDraft} banks={banks} />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className="h-10"
          onClick={() => void save()}
          disabled={busy}
        >
          {busy && <Loader2 aria-hidden className="animate-spin" />}
          {t('actions.save')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="h-10"
          onClick={onDone}
          disabled={busy}
        >
          {t('actions.cancel')}
        </Button>
      </div>
    </div>
  );
}
