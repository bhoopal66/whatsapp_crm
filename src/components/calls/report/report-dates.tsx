'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { periodDays, shiftPeriod } from '@/lib/pbx/call-matrix-params';
import { customProblem, pickedDate, type ReportChange } from './report-url';

export const FIELD =
  'border-input bg-card dark:bg-input/30 text-foreground focus-visible:ring-ring h-8 rounded-md border px-2 text-sm outline-none focus-visible:ring-2';

const THIS = { day: 'today', week: 'thisWeek', month: 'thisMonth' } as const;

/** The day, week or month shown, and the ones beside it. */
export function PeriodNav({
  tab,
  date,
  today,
  onChange,
}: {
  tab: 'day' | 'week' | 'month';
  /** Null is today. */
  date: string | null;
  today: string;
  onChange: (change: ReportChange) => void;
}) {
  const t = useTranslations('CallReports.toolbar');
  // What is being typed: a day of the period shown is stored as its
  // today, which must not jump under the keys.
  const [typed, setTyped] = useState<string | null>(null);
  const shown = date ?? today;
  const [first, last] = periodDays(tab, shown);
  const pick = (value: string) => {
    const next = pickedDate(tab, value, today);
    if (next !== undefined) onChange({ date: next });
  };
  const next = shiftPeriod(tab, shown, 1);
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button
        variant="outline"
        size="icon"
        aria-label={t('previous')}
        title={t('previous')}
        onClick={() => pick(shiftPeriod(tab, shown, -1))}
      >
        <ChevronLeft className="rtl:rotate-180" aria-hidden />
      </Button>
      <input
        type="date"
        aria-label={t('date')}
        value={typed ?? shown}
        min="2000-01-01"
        max={today}
        onChange={(e) => {
          setTyped(e.target.value);
          pick(e.target.value);
        }}
        onBlur={() => setTyped(null)}
        className={FIELD}
      />
      <Button
        variant="outline"
        size="icon"
        aria-label={t('next')}
        title={t('next')}
        disabled={next > today}
        onClick={() => pick(next)}
      >
        <ChevronRight className="rtl:rotate-180" aria-hidden />
      </Button>
      <Button
        variant="outline"
        disabled={first <= today && today <= last}
        onClick={() => onChange({ date: null })}
      >
        {t(THIS[tab])}
      </Button>
    </div>
  );
}

export interface DayDraft {
  from: string;
  to: string;
}

/** The first and last day, read only when applied. */
export function CustomDays({
  draft,
  setDraft,
  onChange,
}: {
  draft: DayDraft;
  setDraft: (draft: DayDraft) => void;
  onChange: (change: ReportChange) => void;
}) {
  const t = useTranslations('CallReports.toolbar');
  const problem = customProblem(draft.from, draft.to);
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) onChange({ ...draft });
      }}
    >
      {(['from', 'to'] as const).map((k) => (
        <label
          key={k}
          className="text-muted-foreground flex items-center gap-1.5 text-xs"
        >
          {t(k)}
          <input
            type="date"
            value={draft[k]}
            min="2000-01-01"
            onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
            className={FIELD}
          />
        </label>
      ))}
      <Button type="submit" disabled={problem !== null}>
        {t('apply')}
      </Button>
      {problem && problem !== 'missing' && (
        <span role="alert" className="text-destructive text-xs">
          {t(problem)}
        </span>
      )}
    </form>
  );
}
