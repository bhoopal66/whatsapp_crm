'use client';

/**
 * What a chat is about, at a glance: its contact's most pressing open
 * bank case (with what it needs next) or open deal as a chip on the chat
 * row, and every open case and deal, as links, in the thread header. Read
 * through the person's own access (RLS); display only. Nothing here is
 * cached beyond the mounted list (conversations and contacts never go in
 * the client cache).
 */
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Briefcase, Handshake } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { useStageLabel } from '@/hooks/use-stage-label';
import { caseStatusView } from '@/lib/cases/ui';
import {
  caseHref,
  fetchContactRecords,
  primaryRecord,
  type CaseNext,
  type CaseRecord,
  type ContactRecords,
  type DealRecord,
} from '@/lib/inbox/record-chips';
import { cn } from '@/lib/utils';

/** Contacts per read, top of the list first, one read at a time. */
export const RECORDS_BATCH = 100;
/** Chips are read again this often while the list is open. */
export const RECORDS_REFRESH_MS = 5 * 60_000;
/** A failed read is asked again after this, doubling up to the refresh. */
export const RECORDS_RETRY_MS = 30_000;

/**
 * The records of these contacts, read in batches of RECORDS_BATCH in the
 * order given (the list's order: the first chips arrive first), one read
 * at a time so a long list never fires a burst. Each contact is asked
 * once, then again every RECORDS_REFRESH_MS. A failed read is retried
 * after RECORDS_RETRY_MS, doubling each time. Entries already read keep
 * their identity until re-read, so a memoised row re-renders only when
 * its own contact's entry arrives.
 */
export function useContactRecords(
  contactIds: readonly string[]
): ReadonlyMap<string, ContactRecords> {
  const [records, setRecords] = useState<ReadonlyMap<string, ContactRecords>>(
    () => new Map()
  );
  // Bumped by the refresh and by a retry: either asks again.
  const [tick, setTick] = useState(0);
  const asked = useRef(new Set<string>());
  const failures = useRef(0);
  const mounted = useRef(true);
  const key = contactIds.join(',');
  useEffect(() => {
    mounted.current = true;
    const refresh = setInterval(() => {
      asked.current.clear();
      setTick((t) => t + 1);
    }, RECORDS_REFRESH_MS);
    return () => {
      mounted.current = false;
      clearInterval(refresh);
    };
  }, []);
  useEffect(() => {
    const missing = [...new Set(key ? key.split(',') : [])].filter(
      (id) => !asked.current.has(id)
    );
    if (missing.length === 0) return;
    for (const id of missing) asked.current.add(id);
    void (async () => {
      for (let i = 0; i < missing.length; i += RECORDS_BATCH) {
        const batch = missing.slice(i, i + RECORDS_BATCH);
        let found: Map<string, ContactRecords>;
        try {
          found = await fetchContactRecords(batch);
        } catch {
          // This batch and the ones after it are asked again later.
          for (const id of missing.slice(i)) asked.current.delete(id);
          const wait = Math.min(
            RECORDS_RETRY_MS * 2 ** failures.current,
            RECORDS_REFRESH_MS
          );
          failures.current += 1;
          setTimeout(() => {
            if (mounted.current) setTick((t) => t + 1);
          }, wait);
          return;
        }
        if (!mounted.current) return;
        failures.current = 0;
        setRecords((prev) => {
          const next = new Map(prev);
          for (const [id, rec] of found) next.set(id, rec);
          return next;
        });
      }
    })();
  }, [key, tick]);
  return records;
}

/** The next action's tone: what needs someone, how urgently. */
const NEXT_TONE: Record<CaseNext['kind'], string> = {
  bank_query: 'text-destructive',
  documents: 'text-warning',
  customer_waiting: 'text-info',
  overdue: 'text-destructive',
};

function NextAction({ next }: { next: CaseNext }) {
  const t = useTranslations('Inbox.records.next');
  return (
    <span className={cn('shrink-0 font-semibold', NEXT_TONE[next.kind])}>
      {next.kind === 'documents'
        ? t('documents', { count: next.missing })
        : t(next.kind)}
    </span>
  );
}

/** "TC-26-04271-RAK · RAK" and then its next action, else its status. */
function CaseLabel({ c }: { c: CaseRecord }) {
  const t = useTranslations('Inbox.records');
  const showStage = useStageLabel();
  return (
    <>
      <span className="truncate">
        <bdi>
          {[c.number ?? t('newCase'), c.bankCode].filter(Boolean).join(' · ')}
        </bdi>
      </span>
      {c.next ? (
        <NextAction next={c.next} />
      ) : (
        <span className="text-wa-text-secondary shrink-0">
          {caseStatusView(c, showStage).text}
        </span>
      )}
    </>
  );
}

function dealText(d: DealRecord, stage: string | null): string {
  return [d.title, stage].filter(Boolean).join(' · ');
}

const ROW_CHIP =
  'bg-card-2 text-wa-text border-wa-divider inline-flex max-w-[18rem] min-w-0 shrink items-center gap-1 rounded-full border px-2 py-0.5 font-medium';

/**
 * The chat row's one chip: the most pressing open case, else the newest
 * deal. Not a link: the whole row already is a button.
 */
export function RowRecordChip({
  records,
}: {
  records: ContactRecords | null | undefined;
}) {
  const t = useTranslations('Inbox.records');
  const showStage = useStageLabel();
  const primary = primaryRecord(records);
  if (!primary) return null;
  if (primary.kind === 'case') {
    return (
      <span className={ROW_CHIP} title={t('caseTitle')}>
        <Briefcase className="h-3 w-3 shrink-0" aria-hidden="true" />
        <CaseLabel c={primary.record} />
        {primary.more > 0 && (
          <span className="text-wa-text-secondary shrink-0">
            <bdi>{t('more', { count: primary.more })}</bdi>
          </span>
        )}
      </span>
    );
  }
  const d = primary.record;
  const stage = d.stageName ? showStage(d.stageName) : null;
  return (
    <span
      className={ROW_CHIP}
      title={t('dealTitle', { text: dealText(d, stage) })}
    >
      <Handshake className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{stage ?? d.title}</span>
      {primary.more > 0 && (
        <span className="text-wa-text-secondary shrink-0">
          <bdi>{t('more', { count: primary.more })}</bdi>
        </span>
      )}
    </span>
  );
}

const HEADER_CHIP =
  'bg-card-2 text-wa-text border-wa-divider hover:bg-muted inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium transition-colors';

/** The thread header's open cases and deals, as links. */
export function RecordLinks({
  records,
}: {
  records: ContactRecords | null | undefined;
}) {
  const t = useTranslations('Inbox.records');
  const showStage = useStageLabel();
  if (!records || (records.cases.length === 0 && records.deals.length === 0))
    return null;
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
      {records.cases.map((c) => (
        <Link
          key={c.id}
          href={caseHref(c)}
          className={HEADER_CHIP}
          title={t('openCase')}
        >
          <Briefcase className="h-3 w-3 shrink-0" aria-hidden="true" />
          <CaseLabel c={c} />
        </Link>
      ))}
      {records.deals.map((d) => (
        <Link
          key={d.id}
          href="/pipelines"
          className={HEADER_CHIP}
          title={t('openDeals')}
        >
          <Handshake className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {dealText(d, d.stageName ? showStage(d.stageName) : null)}
          </span>
        </Link>
      ))}
    </div>
  );
}

/**
 * The thread header's records: each open case (opening it, on the
 * documents tab when documents are what it needs) and each open deal
 * (opening the pipelines board, which has no page per deal).
 */
export function ThreadRecordChips({ contactId }: { contactId: string }) {
  const records = useContactRecords([contactId]).get(contactId);
  return <RecordLinks records={records} />;
}

/** For the row: whether it has a chip to show (the third line's rule). */
export function hasRecordChip(
  records: ContactRecords | null | undefined
): boolean {
  return primaryRecord(records) !== null;
}
