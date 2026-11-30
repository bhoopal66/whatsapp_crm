'use client';

/**
 * The Sorting queue's "Jev reads this as" lines (migration 373): for the
 * upload in focus, the answers Jev gave with a Strong or Possible band,
 * only while its bank is in mode "On" (the database decides; nothing in
 * shadow or off). Advice only: nothing here fills the sort form, files,
 * rejects or sends; the person sorting decides. A failed read shows
 * nothing rather than an error, so the queue never waits on Jev.
 */
import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { docTypeLabel } from '@/lib/desk/doc-types';
import {
  bandBadge,
  judgmentWording,
  type ShownJudgment,
} from '@/lib/desk/judge';
import type { DeskBank } from '@/lib/desk/store';

import { deskApi } from './desk-api';

export function JevReads({
  itemId,
  banks,
}: {
  itemId: string;
  banks: readonly DeskBank[];
}) {
  const [rows, setRows] = useState<ShownJudgment[]>([]);
  useEffect(() => {
    let live = true;
    void deskApi.shownJudgments(itemId).then((r) => {
      if (live && r.ok) setRows(r.data);
    });
    return () => {
      live = false;
    };
  }, [itemId]);
  return <JevReadsList rows={rows} banks={banks} />;
}

/** The lines themselves; nothing at all when there is nothing shown. */
export function JevReadsList({
  rows,
  banks,
}: {
  rows: readonly ShownJudgment[];
  banks: readonly DeskBank[];
}) {
  const t = useTranslations('Desk.jevRead');
  if (rows.length === 0) return null;
  const answerText = (j: ShownJudgment) => {
    const w = judgmentWording(j);
    if (w.kind === 'bank')
      return banks.find((b) => b.bankCode === w.code)?.bankName ?? w.code;
    if (w.kind === 'doc') return docTypeLabel(w.key);
    return t(`answers.${w.key}`);
  };
  return (
    <section
      aria-label={t('title')}
      className="bg-card-2 space-y-1 rounded-md border px-3 py-2"
    >
      <p className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
        <Sparkles className="size-3.5" aria-hidden />
        {t('title')}
      </p>
      <ul className="space-y-1">
        {rows.map((j) => {
          const w = judgmentWording(j);
          const b = bandBadge(j.band);
          return (
            <li
              key={j.questionId}
              className="flex flex-wrap items-center gap-2"
            >
              <span className="text-muted-foreground">
                {t(`questions.${w.question}`)}
              </span>
              <span className="text-foreground font-medium">
                {answerText(j)}
              </span>
              <Badge variant="outline" className={b.className}>
                {t(b.labelKey)}
              </Badge>
            </li>
          );
        })}
      </ul>
      <p className="text-muted-foreground text-xs">{t('adviceOnly')}</p>
    </section>
  );
}
