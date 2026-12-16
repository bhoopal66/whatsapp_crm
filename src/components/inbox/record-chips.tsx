'use client';

/**
 * What a chat is about, at a glance: its contact's open bank case or open
 * deal as a chip on the chat row, and every open case and deal, as links,
 * in the thread header. Read through the person's own access (RLS) in one
 * batch per set of rows; display only. Nothing here is cached beyond the
 * mounted list (conversations and contacts never go in the client cache).
 */
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Briefcase, Handshake } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { useStageLabel } from '@/hooks/use-stage-label';
import {
  fetchContactRecords,
  primaryRecord,
  type CaseRecord,
  type ContactRecords,
  type DealRecord,
} from '@/lib/inbox/record-chips';

/**
 * The records of these contacts, read once per contact while mounted.
 * Entries already read keep their identity, so a memoised row re-renders
 * only when its own contact's entry arrives. A failed read leaves those
 * contacts unread, to be asked again when the rows next change.
 */
export function useContactRecords(
  contactIds: readonly string[]
): ReadonlyMap<string, ContactRecords> {
  const [records, setRecords] = useState<ReadonlyMap<string, ContactRecords>>(
    () => new Map()
  );
  const asked = useRef(new Set<string>());
  const mounted = useRef(true);
  const key = contactIds.join(',');
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const missing = [...new Set(key ? key.split(',') : [])].filter(
      (id) => !asked.current.has(id)
    );
    if (missing.length === 0) return;
    for (const id of missing) asked.current.add(id);
    fetchContactRecords(missing).then(
      (found) => {
        if (!mounted.current) return;
        setRecords((prev) => {
          const next = new Map(prev);
          for (const [id, rec] of found) next.set(id, rec);
          return next;
        });
      },
      () => {
        for (const id of missing) asked.current.delete(id);
      }
    );
  }, [key]);
  return records;
}

const ROW_CHIP =
  'bg-card-2 text-wa-text inline-flex max-w-[16rem] min-w-0 shrink items-center gap-1 rounded-full border border-wa-divider px-2 py-0.5 font-medium';

function caseText(c: CaseRecord, stage: string, newCase: string): string {
  return [c.number ?? newCase, c.bankCode, stage].filter(Boolean).join(' · ');
}

function dealText(d: DealRecord, stage: string | null): string {
  return [d.title, stage].filter(Boolean).join(' · ');
}

/** The chat row's one chip: the newest open case, else the newest deal. */
export function RowRecordChip({
  records,
}: {
  records: ContactRecords | null | undefined;
}) {
  const t = useTranslations('Inbox.records');
  const showStage = useStageLabel();
  const primary = primaryRecord(records);
  if (!primary) return null;
  const isCase = primary.kind === 'case';
  const text = isCase
    ? caseText(primary.record, showStage(primary.record.stage), t('newCase'))
    : primary.record.stageName
      ? showStage(primary.record.stageName)
      : primary.record.title;
  const Icon = isCase ? Briefcase : Handshake;
  return (
    <span
      className={ROW_CHIP}
      title={
        isCase
          ? t('caseTitle', { text })
          : t('dealTitle', {
              text: dealText(
                primary.record,
                primary.record.stageName
                  ? showStage(primary.record.stageName)
                  : null
              ),
            })
      }
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{text}</span>
      {primary.more > 0 && (
        <span className="text-wa-text-secondary shrink-0">
          {t('more', { count: primary.more })}
        </span>
      )}
    </span>
  );
}

const HEADER_CHIP =
  'bg-card-2 text-wa-text hover:bg-muted inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-wa-divider px-2 py-0.5 text-xs font-medium transition-colors';

/**
 * The thread header's records: each open case (opening it) and each open
 * deal (opening the pipelines board, which has no page per deal).
 */
export function ThreadRecordChips({ contactId }: { contactId: string }) {
  const t = useTranslations('Inbox.records');
  const showStage = useStageLabel();
  const records = useContactRecords([contactId]).get(contactId);
  if (!records || (records.cases.length === 0 && records.deals.length === 0))
    return null;
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
      {records.cases.map((c) => (
        <Link
          key={c.id}
          href={`/cases/${encodeURIComponent(c.id)}`}
          className={HEADER_CHIP}
          title={t('openCase')}
        >
          <Briefcase className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {caseText(c, showStage(c.stage), t('newCase'))}
          </span>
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

/** For the row: whether it has a chip to show (the third line's rule). */
export function hasRecordChip(
  records: ContactRecords | null | undefined
): boolean {
  return primaryRecord(records) !== null;
}
