'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { Info, Loader2, RefreshCw, Timer } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { EmptyState } from '@/components/dashboard/empty-state';
import { Skeleton } from '@/components/dashboard/skeleton';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { DEFAULT_FUNNEL_RANGE } from '@/lib/reports/funnel';
import { shownReport } from '@/lib/reports/shown-report';
import {
  DEFAULT_STUCK_DAYS,
  STUCK_DAY_OPTIONS,
  coordinatorColumns,
  hasAmounts,
  trendChange,
  type Reminder,
  type SubmissionReport,
} from '@/lib/reports/submissions';
import { RANGE_PRESETS, type RangePreset } from '@/lib/team-activity/range';
import { cn } from '@/lib/utils';

type LoadError = 'load' | 'notMigrated';

function viewerZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// A fixed locale, as on the other reports: one set of digits in every
// language, and the same on the server and in the browser.
const nf = new Intl.NumberFormat('en-US');
const daysNf = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const amountNf = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const days = (d: number | null) => (d === null ? '—' : daysNf.format(d));
const count = (n: number) => nf.format(n);
const amount = (a: string | null) =>
  a === null ? '—' : amountNf.format(Number(a));

const th = 'px-3 py-2 font-medium whitespace-nowrap';
const td = 'px-3 py-2 tabular-nums';

export default function SubmissionsReportPage() {
  const t = useTranslations('SubmissionsReport');
  const [range, setRange] = useState<RangePreset>(DEFAULT_FUNNEL_RANGE);
  const [stuckDays, setStuckDays] = useState<number>(DEFAULT_STUCK_DAYS);
  const [loaded, setLoaded] = useState<{
    report: SubmissionReport;
    key: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // The viewer's zone is added at request time (never rendered).
  const withZone = useCallback(
    () =>
      new URLSearchParams({
        range,
        stuck: String(stuckDays),
        tz: viewerZone(),
      }).toString(),
    [range, stuckDays]
  );

  useEffect(() => {
    let cancelled = false;
    const key = withZone();
    void fetch(`/api/reports/submissions?${key}`)
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as {
          report?: SubmissionReport;
        } | null;
        if (cancelled) return;
        if (!res.ok || !body?.report) {
          setError(res.status === 503 ? 'notMigrated' : 'load');
          return;
        }
        setError(null);
        setLoaded({ report: body.report, key });
      })
      .catch(() => {
        if (!cancelled) setError('load');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [withZone, reloadKey]);

  const queryKey = useMemo(() => withZone(), [withZone]);
  const reload = useCallback(() => {
    setLoading(true);
    setReloadKey((k) => k + 1);
  }, []);

  // Figures fetched for another period are not shown under this one.
  const report = shownReport(loaded, queryKey)?.report ?? null;

  const periodItems = Object.fromEntries(
    RANGE_PRESETS.map((p) => [p, t(`periods.${p}`)])
  ) as Record<string, string>;
  const stuckItems = Object.fromEntries(
    STUCK_DAY_OPTIONS.map((d) => [String(d), t('stuckOption', { days: d })])
  ) as Record<string, string>;

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-muted-foreground text-xs font-medium">
              {t('period')}
            </span>
            <Select
              value={range}
              items={periodItems}
              onValueChange={(v: unknown) => {
                if (
                  typeof v === 'string' &&
                  (RANGE_PRESETS as readonly string[]).includes(v)
                ) {
                  setLoading(true);
                  setRange(v as RangePreset);
                }
              }}
            >
              <SelectTrigger
                className="w-full min-w-0 sm:w-40"
                aria-label={t('period')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(periodItems).map(([v, l]) => (
                  <SelectItem key={v} value={v}>
                    {l}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-muted-foreground text-xs font-medium">
              {t('stuckAfter')}
            </span>
            <Select
              value={String(stuckDays)}
              items={stuckItems}
              onValueChange={(v: unknown) => {
                const n = Number(v);
                if ((STUCK_DAY_OPTIONS as readonly number[]).includes(n)) {
                  setLoading(true);
                  setStuckDays(n);
                }
              }}
            >
              <SelectTrigger
                className="w-full min-w-0 sm:w-40"
                aria-label={t('stuckAfter')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(stuckItems).map(([v, l]) => (
                  <SelectItem key={v} value={v}>
                    {l}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </div>
        <Button
          type="button"
          variant="outline"
          size="icon-lg"
          onClick={reload}
          disabled={loading}
          aria-label={t('refresh')}
        >
          {loading ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <RefreshCw className="size-4" />
          )}
        </Button>
      </div>

      <div className="border-border bg-card text-muted-foreground flex gap-3 rounded-xl border px-4 py-3 text-sm">
        <Info className="text-info mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p>{t('intro')}</p>
          <p>{t('measureNote')}</p>
        </div>
      </div>

      {error && (
        <div className="border-destructive/30 bg-destructive-soft text-destructive flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm">
          <span>
            {error === 'notMigrated' ? t('notMigrated') : t('loadFailed')}
          </span>
          {error === 'load' && (
            <Button type="button" variant="outline" onClick={reload}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {!report ? (
        loading ? (
          <Skeleton className="h-[280px] w-full rounded-xl" />
        ) : null
      ) : report.totals.open === 0 && report.totals.approved === 0 ? (
        <EmptyState
          icon={Timer}
          title={t('empty.title')}
          hint={t('empty.hint')}
        />
      ) : (
        <div
          className={cn(
            'space-y-6 transition-opacity',
            loading && 'opacity-60'
          )}
          aria-busy={loading}
        >
          <Tiles report={report} />
          <StatusTable report={report} />
          <CoordinatorTable report={report} />
          <StuckTable report={report} />
          {report.remindersInstalled && <Replies report={report} />}
          <BankTable report={report} />
          <WeekTable report={report} />
        </div>
      )}
    </div>
  );
}

function Tile({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: 'warning';
}) {
  return (
    <div className="border-border bg-card rounded-xl border px-4 py-3">
      <div className="text-muted-foreground text-xs font-medium">{label}</div>
      <div
        className={cn(
          'mt-1 text-2xl font-semibold tabular-nums',
          tone === 'warning' && 'text-warning'
        )}
      >
        {/* A figure reads left to right in Arabic too: "-9.5", not "9.5-". */}
        <span dir="ltr">{value}</span>
      </div>
      {hint && (
        <div className="text-muted-foreground mt-0.5 text-xs">{hint}</div>
      )}
    </div>
  );
}

function Tiles({ report }: { report: SubmissionReport }) {
  const t = useTranslations('SubmissionsReport');
  const tt = report.totals;
  const change = trendChange(report.weeks, (w) => w.avgOpenDays);
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <Tile
        label={t('tiles.open')}
        value={count(tt.open)}
        hint={
          hasAmounts(report)
            ? t('tiles.openHint', { amount: amount(tt.openAmount) })
            : undefined
        }
      />
      <Tile
        label={t('tiles.toSubmit')}
        value={count(tt.toSubmit)}
        hint={
          tt.toSubmitMeasured > 0
            ? t('tiles.toSubmitHint', { days: days(tt.avgToSubmitDays) })
            : undefined
        }
      />
      <Tile
        label={t('tiles.stuck', { days: report.stuckDays })}
        value={count(tt.stuck)}
        tone={tt.stuck > 0 ? 'warning' : undefined}
      />
      <Tile
        label={t('tiles.submitToApproval')}
        value={days(tt.avgSubmitDays)}
        hint={t('tiles.submitHint', {
          median: days(tt.medianSubmitDays),
          count: tt.submitMeasured,
        })}
      />
      <Tile
        label={t('tiles.openToApproval')}
        value={days(tt.avgOpenDays)}
        hint={t('tiles.openToApprovalHint', {
          median: days(tt.medianOpenDays),
          count: tt.approved,
        })}
      />
      <Tile
        label={t('tiles.trend')}
        value={
          change === null
            ? '—'
            : `${change > 0 ? '+' : ''}${daysNf.format(change)}`
        }
        hint={
          change === null
            ? t('tiles.trendNone')
            : change < 0
              ? t('tiles.trendFaster')
              : change > 0
                ? t('tiles.trendSlower')
                : t('tiles.trendSame')
        }
      />
    </div>
  );
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div>
        <h2 className="text-foreground text-sm font-semibold">{title}</h2>
        {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
      </div>
      <div className="border-border bg-card overflow-x-auto rounded-xl border">
        {children}
      </div>
    </section>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="text-muted-foreground px-4 py-3 text-sm">{text}</p>;
}

function StatusTable({ report }: { report: SubmissionReport }) {
  const t = useTranslations('SubmissionsReport');
  const amounts = hasAmounts(report);
  return (
    <Section title={t('statuses.title')} hint={t('statuses.hint')}>
      {report.statuses.length === 0 ? (
        <Empty text={t('statuses.empty')} />
      ) : (
        <table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="border-border text-muted-foreground border-b text-xs">
              <th scope="col" className={cn(th, 'text-start')}>
                {t('statuses.status')}
              </th>
              <th scope="col" className={cn(th, 'text-end')}>
                {t('statuses.cases')}
              </th>
              <th scope="col" className={cn(th, 'text-end')}>
                {t('statuses.stuck')}
              </th>
              <th scope="col" className={cn(th, 'text-end')}>
                {t('statuses.avgDays')}
              </th>
              <th scope="col" className={cn(th, 'text-end')}>
                {t('statuses.maxDays')}
              </th>
              {amounts && (
                <th scope="col" className={cn(th, 'text-end')}>
                  {t('statuses.amount')}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {report.statuses.map((s) => (
              <tr
                key={`${s.status}-${s.fromStage}`}
                className="border-border border-b last:border-b-0"
              >
                <td className="px-3 py-2">
                  <span className="font-medium">{s.status}</span>
                  {s.fromStage && (
                    <span className="text-muted-foreground ms-2 text-xs">
                      {t('statuses.fromStage')}
                    </span>
                  )}
                </td>
                <td className={cn(td, 'text-end')}>{count(s.cases)}</td>
                <td
                  className={cn(
                    td,
                    'text-end',
                    s.stuck > 0 && 'text-warning font-medium'
                  )}
                >
                  {count(s.stuck)}
                </td>
                <td className={cn(td, 'text-end')}>{days(s.avgDays)}</td>
                <td className={cn(td, 'text-end')}>{days(s.maxDays)}</td>
                {amounts && (
                  <td className={cn(td, 'text-end')}>{amount(s.amount)}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function CoordinatorTable({ report }: { report: SubmissionReport }) {
  const t = useTranslations('SubmissionsReport');
  return (
    <Section
      title={t('coordinators.title')}
      hint={
        t('coordinators.hint', { days: report.stuckDays }) +
        (report.remindersInstalled ? ` ${t('coordinators.remindersHint')}` : '')
      }
    >
      {report.coordinators.length === 0 ? (
        <Empty text={t('coordinators.empty')} />
      ) : (
        <table className="w-full min-w-[860px] text-sm">
          <thead>
            <tr className="border-border text-muted-foreground border-b text-xs">
              <th scope="col" className={cn(th, 'text-start')}>
                {t('coordinators.person')}
              </th>
              {coordinatorColumns(report).map((k) => (
                <th key={k} scope="col" className={cn(th, 'text-end')}>
                  {t(`coordinators.${k}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {report.coordinators.map((c) => (
              <tr
                key={c.userId ?? 'none'}
                className="border-border border-b last:border-b-0"
              >
                <td className="px-3 py-2 font-medium">
                  {c.userId === null
                    ? t('coordinators.none')
                    : c.name || t('coordinators.unnamed')}
                </td>
                <td className={cn(td, 'text-end')}>{count(c.open)}</td>
                <td className={cn(td, 'text-end')}>{count(c.toSubmit)}</td>
                <td
                  className={cn(
                    td,
                    'text-end',
                    c.stuck > 0 && 'text-warning font-medium'
                  )}
                >
                  {count(c.stuck)}
                </td>
                <td className={cn(td, 'text-end')}>{days(c.oldestDays)}</td>
                <td className={cn(td, 'text-end')}>{count(c.approved)}</td>
                <td className={cn(td, 'text-end')}>{days(c.avgOpenDays)}</td>
                {report.remindersInstalled && (
                  <>
                    <td
                      className={cn(
                        td,
                        'text-end',
                        c.openReminders > 0 && 'text-warning font-medium'
                      )}
                    >
                      {count(c.openReminders)}
                    </td>
                    <td className={cn(td, 'text-end')}>
                      {count(c.answeredReminders)}
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function ReminderCell({ reminder }: { reminder: Reminder | null }) {
  const t = useTranslations('SubmissionsReport');
  if (!reminder)
    return (
      <span className="text-muted-foreground">{t('stuck.noReminder')}</span>
    );
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="text-muted-foreground text-xs">{reminder.question}</div>
      {reminder.answer ? (
        <div className="whitespace-pre-wrap">{reminder.answer}</div>
      ) : (
        <Badge className="bg-warning-soft text-warning">
          {t('stuck.noAnswer')}
        </Badge>
      )}
    </div>
  );
}

function StuckTable({ report }: { report: SubmissionReport }) {
  const t = useTranslations('SubmissionsReport');
  return (
    <Section
      title={t('stuck.title', { days: report.stuckDays })}
      hint={[
        report.remindersInstalled
          ? t('stuck.hintWithReminders')
          : t('stuck.hint'),
        // The SQL sends the 200 longest.
        report.totals.stuck > report.stuck.length &&
          t('stuck.more', {
            shown: report.stuck.length,
            total: report.totals.stuck,
          }),
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {report.stuck.length === 0 ? (
        <Empty text={t('stuck.empty')} />
      ) : (
        <table className="w-full min-w-[960px] text-sm">
          <thead>
            <tr className="border-border text-muted-foreground border-b text-xs">
              <th scope="col" className={cn(th, 'text-start')}>
                {t('stuck.case')}
              </th>
              <th scope="col" className={cn(th, 'text-start')}>
                {t('stuck.bank')}
              </th>
              <th scope="col" className={cn(th, 'text-start')}>
                {t('stuck.status')}
              </th>
              <th scope="col" className={cn(th, 'text-end')}>
                {t('stuck.days')}
              </th>
              <th scope="col" className={cn(th, 'text-start')}>
                {t('stuck.coordinator')}
              </th>
              {report.remindersInstalled && (
                <th scope="col" className={cn(th, 'text-start')}>
                  {t('stuck.reminder')}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {report.stuck.map((s) => (
              <tr
                key={s.caseId}
                className="border-border border-b align-top last:border-b-0"
              >
                <td className="px-3 py-2">
                  <Link
                    href={`/cases/${s.caseId}`}
                    className="text-primary font-medium hover:underline"
                  >
                    {s.refNumber ?? t('stuck.openCase')}
                  </Link>
                  {s.customer && (
                    <div className="text-muted-foreground text-xs">
                      {s.customer}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2">{s.bankName ?? '—'}</td>
                <td className="px-3 py-2">
                  {s.status}
                  {s.fromStage && (
                    <span className="text-muted-foreground ms-1 text-xs">
                      {t('statuses.fromStage')}
                    </span>
                  )}
                </td>
                <td className={cn(td, 'text-warning text-end font-medium')}>
                  {days(s.days)}
                </td>
                <td className="px-3 py-2">
                  {s.coordinator ??
                    (s.coordinatorId
                      ? t('coordinators.unnamed')
                      : t('coordinators.none'))}
                </td>
                {report.remindersInstalled && (
                  <td className="max-w-[320px] px-3 py-2">
                    <ReminderCell reminder={s.reminder} />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function Replies({ report }: { report: SubmissionReport }) {
  const t = useTranslations('SubmissionsReport');
  const format = useFormatter();
  return (
    <Section title={t('replies.title')} hint={t('replies.hint')}>
      {report.replies.length === 0 ? (
        <Empty text={t('replies.empty')} />
      ) : (
        <ul className="divide-border divide-y">
          {report.replies.map((r) => (
            <li
              key={`${r.caseId}-${r.answeredAt}`}
              className="space-y-1 px-4 py-3 text-sm"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Link
                  href={`/cases/${r.caseId}`}
                  className="text-primary font-medium hover:underline"
                >
                  {r.refNumber ?? t('stuck.openCase')}
                </Link>
                {r.customer && (
                  <span className="text-muted-foreground">{r.customer}</span>
                )}
                <Badge
                  className={
                    r.purpose === 'bank_feedback'
                      ? 'bg-info-soft text-info'
                      : 'bg-warning-soft text-warning'
                  }
                >
                  {r.purpose === 'bank_feedback'
                    ? t('replies.bankFeedback')
                    : t('replies.notSubmitted')}
                </Badge>
                <span className="text-muted-foreground text-xs">
                  {r.coordinator ?? t('coordinators.unnamed')}
                  {r.answeredAt &&
                    ` · ${format.dateTime(new Date(r.answeredAt), {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })}`}
                </span>
              </div>
              <div className="text-muted-foreground text-xs">{r.question}</div>
              <div className="whitespace-pre-wrap">{r.answer}</div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function BankTable({ report }: { report: SubmissionReport }) {
  const t = useTranslations('SubmissionsReport');
  if (report.banks.length === 0) return null;
  return (
    <Section title={t('banks.title')}>
      <table className="w-full min-w-[560px] text-sm">
        <thead>
          <tr className="border-border text-muted-foreground border-b text-xs">
            <th scope="col" className={cn(th, 'text-start')}>
              {t('banks.bank')}
            </th>
            {(
              ['open', 'approved', 'avgSubmitDays', 'avgOpenDays'] as const
            ).map((k) => (
              <th key={k} scope="col" className={cn(th, 'text-end')}>
                {t(`banks.${k}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {report.banks.map((b) => (
            <tr
              key={b.bankCode ?? 'none'}
              className="border-border border-b last:border-b-0"
            >
              <td className="px-3 py-2 font-medium">
                {b.bankName ?? b.bankCode ?? t('banks.none')}
              </td>
              <td className={cn(td, 'text-end')}>{count(b.open)}</td>
              <td className={cn(td, 'text-end')}>{count(b.approved)}</td>
              <td className={cn(td, 'text-end')}>{days(b.avgSubmitDays)}</td>
              <td className={cn(td, 'text-end')}>{days(b.avgOpenDays)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

function WeekTable({ report }: { report: SubmissionReport }) {
  const t = useTranslations('SubmissionsReport');
  if (report.weeks.length === 0) return null;
  return (
    <Section title={t('weeks.title')} hint={t('weeks.hint')}>
      <table className="w-full min-w-[480px] text-sm">
        <thead>
          <tr className="border-border text-muted-foreground border-b text-xs">
            <th scope="col" className={cn(th, 'text-start')}>
              {t('weeks.week')}
            </th>
            {(['approved', 'avgSubmitDays', 'avgOpenDays'] as const).map(
              (k) => (
                <th key={k} scope="col" className={cn(th, 'text-end')}>
                  {t(`weeks.${k}`)}
                </th>
              )
            )}
          </tr>
        </thead>
        <tbody>
          {report.weeks.map((w) => (
            <tr key={w.week} className="border-border border-b last:border-b-0">
              <td className={cn(td, 'text-start')}>{w.week}</td>
              <td className={cn(td, 'text-end')}>{count(w.approved)}</td>
              <td className={cn(td, 'text-end')}>{days(w.avgSubmitDays)}</td>
              <td className={cn(td, 'text-end')}>{days(w.avgOpenDays)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}
