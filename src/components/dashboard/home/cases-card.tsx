'use client';

import Link from 'next/link';
import { Briefcase } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { useStageLabel } from '@/hooks/use-stage-label';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import {
  caseStatusView,
  formatAed,
  stageChipClass,
  type InboxRow,
  type InboxSlaState,
} from '@/lib/cases/ui';
import {
  casesHref,
  formatFigure,
  summarizeCases,
  type CaseStageCount,
} from '@/lib/dashboard/home/cases';
import {
  caseAgeHref,
  chooseAgeBuckets,
  type CaseAges,
} from '@/lib/dashboard/home/case-age';
import { fetchCaseAges, type OpenCases } from '@/lib/dashboard/home/sources';
import { cn } from '@/lib/utils';
import { DashboardPanel, PanelEmpty } from './panel';
import { Stat } from './stat';
import { useWidgetData, type WidgetData } from './use-widget-data';

export interface CasesCardProps {
  cases: WidgetData<OpenCases>;
  /** Whose cases these are: an agent's own, a leader's team's, or all. */
  role: AccountRole;
  /** With `refreshKey`, names the age counts' load when the list was cut. */
  accountId?: string | null;
  refreshKey?: number;
  className?: string;
}

const CHIP =
  'inline-flex max-w-full items-center truncate rounded-full px-2 py-0.5 text-xs font-medium';

/** The cases inbox's SLA chip colours. */
const SLA_CHIP: Record<InboxSlaState, string> = {
  on_track: 'bg-success-soft text-success ring-1 ring-success/30 ring-inset',
  due_soon: 'bg-warning-soft text-warning ring-1 ring-warning/30 ring-inset',
  overdue:
    'bg-destructive-soft text-destructive ring-1 ring-destructive/30 ring-inset',
};

/**
 * The open cases this person may read (the page's one list, scoped by
 * the server to their role): the inbox's flag counts, each opening the
 * inbox filtered to it, the most urgent five, and — for leaders and up
 * on a wide enough card — how the cases spread over the stages.
 */
export function CasesCard({
  cases,
  role,
  accountId = null,
  refreshKey = 0,
  className,
}: CasesCardProps) {
  const t = useTranslations('Dashboard.home.cases');
  // A cut list is a biased sample: the bar then waits for the server's
  // count of every open case, and without it is not drawn.
  const cut = !!cases.data?.truncated;
  const ages = useWidgetData(
    cut && accountId ? `caseAges:${accountId}:${refreshKey}` : null,
    fetchCaseAges
  );
  const title = hasMinRole(role, 'admin')
    ? t('titleAll')
    : role === 'team_leader'
      ? t('titleTeam')
      : t('titleMine');
  const s = cases.data
    ? summarizeCases(cases.data.rows, cases.data.truncated)
    : null;
  const showStages = hasMinRole(role, 'team_leader');

  return (
    <DashboardPanel
      title={title}
      icon={Briefcase}
      tone="violet"
      action={{ href: '/cases', label: t('action') }}
      loading={cases.loading && !cases.data}
      error={cases.error && !cases.data}
      onRetry={cases.reload}
      className={className}
    >
      {s && cases.data && cases.data.rows.length === 0 ? (
        <PanelEmpty icon={Briefcase} title={t('empty')} hint={t('emptyHint')} />
      ) : s ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2 @md:grid-cols-3 @3xl:grid-cols-6">
            <Stat
              label={t('open')}
              value={formatFigure(s.open)}
              hint={
                s.leads.count > 0
                  ? t('leads', {
                      count: s.leads.count,
                      shown: formatFigure(s.leads),
                    })
                  : undefined
              }
              href={casesHref()}
            />
            <Stat
              label={t('overdue')}
              value={formatFigure(s.overdue)}
              tone={s.overdue.count > 0 ? 'destructive' : 'default'}
              href={casesHref({ slaState: 'overdue' })}
            />
            <Stat
              label={t('dueSoon')}
              value={formatFigure(s.dueSoon)}
              tone={s.dueSoon.count > 0 ? 'warning' : 'default'}
              href={casesHref({ slaState: 'due_soon' })}
            />
            <Stat
              label={t('customerWaiting')}
              value={formatFigure(s.customerWaiting)}
              href={casesHref({ customerWaiting: true })}
            />
            <Stat
              label={t('documentsMissing')}
              value={formatFigure(s.documentsMissing)}
              href={casesHref({ documentsMissing: true })}
            />
            <Stat
              label={t('bankQueries')}
              value={formatFigure(s.bankQueries)}
              href={casesHref({ bankQueryOpen: true })}
            />
          </div>
          {cases.data && (
            <AgeBar
              rows={cases.data.rows}
              truncated={cases.data.truncated}
              ages={ages.data}
            />
          )}
          <div
            className={cn(
              'grid grid-cols-1 gap-4',
              showStages && '@2xl:grid-cols-2'
            )}
          >
            <UrgentList rows={s.urgent} />
            {showStages && (
              <StageBars stages={s.byStage} className="hidden @2xl:block" />
            )}
          </div>
        </div>
      ) : null}
    </DashboardPanel>
  );
}

/** Quiet longest last: calm to alarming. */
const AGE_TONE = [
  'bg-success',
  'bg-info',
  'bg-warning',
  'bg-destructive/60',
  'bg-destructive',
] as const;

/**
 * The open cases by how long each has gone without activity: one bar in
 * five parts, and under it each part's days and count, opening the cases
 * list with no activity for at least that long.
 */
export function AgeBar({
  rows,
  truncated,
  ages = null,
  now = new Date(),
}: {
  rows: readonly InboxRow[];
  truncated: boolean;
  /** The server's counts of every open case; read when `truncated`. */
  ages?: CaseAges | null;
  now?: Date;
}) {
  const t = useTranslations('Dashboard.home.cases');
  const chosen = chooseAgeBuckets({ rows, truncated }, ages, now);
  if (!chosen || chosen.counted === 0) return null;
  const { buckets } = chosen;
  const label = (b: (typeof buckets)[number]) =>
    b.maxDays === null
      ? t('ageOver', { days: b.minDays - 1 })
      : t('ageRange', { min: b.minDays, max: b.maxDays });
  return (
    <div className="min-w-0">
      <h3 className="text-muted-foreground mb-2 text-xs font-semibold">
        {t('byAge')}
      </h3>
      <div
        className="bg-card-2 flex h-2 w-full overflow-hidden rounded-full"
        aria-hidden="true"
      >
        {buckets.map((b, i) =>
          b.count.count > 0 ? (
            <span
              key={b.minDays}
              className={cn('h-full', AGE_TONE[i])}
              style={{ width: `${b.share * 100}%` }}
            />
          ) : null
        )}
      </div>
      <ul className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 @md:grid-cols-5">
        {buckets.map((b, i) => (
          <li key={b.minDays} className="min-w-0">
            <Link
              href={caseAgeHref(b)}
              title={
                b.minDays > 0 ? t('ageLink', { days: b.minDays }) : undefined
              }
              className="hover:bg-muted flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-xs transition-colors"
            >
              <span
                className={cn('size-2 shrink-0 rounded-full', AGE_TONE[i])}
                aria-hidden="true"
              />
              <span className="text-muted-foreground truncate">{label(b)}</span>
              <span className="text-foreground ms-auto font-semibold tabular-nums">
                {formatFigure(b.count)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground mt-2 text-xs">{t('ageHint')}</p>
    </div>
  );
}

function UrgentList({ rows }: { rows: InboxRow[] }) {
  const t = useTranslations('Dashboard.home.cases');
  const tCases = useTranslations('Cases');
  const showStage = useStageLabel();
  const locale = useLocale();
  return (
    <div className="min-w-0">
      <h3 className="text-muted-foreground mb-2 text-xs font-semibold">
        {t('urgent')}
      </h3>
      <ul className="space-y-1.5">
        {rows.map((r) => {
          const amount = formatAed(r.amount, locale);
          return (
            <li key={r.caseId}>
              <Link
                href={`/cases/${r.caseId}`}
                className="bg-card-2 hover:bg-muted flex min-w-0 items-center gap-3 rounded-lg px-3 py-2 transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-foreground truncate text-sm font-medium">
                    {r.contactName ?? r.contactOwnName ?? t('noCustomer')}
                  </p>
                  <p className="text-muted-foreground truncate text-xs">
                    {r.bankName ?? r.bankCode ?? t('noBank')} ·{' '}
                    {caseStatusView(r, showStage).text}
                  </p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  {r.slaState && (
                    <span className={cn(CHIP, SLA_CHIP[r.slaState])}>
                      {tCases(`sla.${r.slaState}`)}
                    </span>
                  )}
                  {amount && (
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {amount}
                    </span>
                  )}
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function StageBars({
  stages,
  className,
}: {
  stages: CaseStageCount[];
  className?: string;
}) {
  const t = useTranslations('Dashboard.home.cases');
  const showStage = useStageLabel();
  return (
    <div className={cn('min-w-0', className)}>
      <h3 className="text-muted-foreground mb-2 text-xs font-semibold">
        {t('byStage')}
      </h3>
      <ul className="space-y-2">
        {stages.map((s) => (
          <li key={s.stage} className="flex items-center gap-2">
            <span
              className={cn(CHIP, 'w-36 shrink-0', stageChipClass(s.stage))}
            >
              {showStage(s.stage)}
            </span>
            <span className="bg-card-2 h-2 min-w-0 flex-1 overflow-hidden rounded-full">
              <span
                className="bg-primary block h-full rounded-full"
                style={{ width: `${Math.max(4, s.share * 100)}%` }}
              />
            </span>
            <span className="text-foreground w-8 shrink-0 text-end text-xs font-semibold tabular-nums">
              {s.count}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
