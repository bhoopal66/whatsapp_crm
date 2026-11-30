'use client';

import { Briefcase, DatabaseZap } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useAuth } from '@/hooks/use-auth';
import {
  TEAM_CASE_PERIODS,
  buildTeamCaseTable,
  loadTeamCases,
  teamCasesSince,
  type TeamCasePeriod,
} from '@/lib/dashboard/home/team-cases';
import { createClient } from '@/lib/supabase/client';
import { cn } from '@/lib/utils';

import { DashboardPanel, PanelEmpty } from './panel';
import { useWidgetData } from './use-widget-data';

/**
 * New and submitted cases per team member (migration 356). The database
 * counts only the cases the viewer may read, so a team leader sees their
 * team, an admin the workspace. New = opened in the period (NEW-
 * numbers), submitted = moved to SUB- in the period; the last two columns
 * are what each person holds open now.
 */
export function TeamCasesCard({
  refreshKey,
  className,
}: {
  refreshKey: number;
  className?: string;
}) {
  const t = useTranslations('Dashboard.home.teamCases');
  const { accountId, profileLoading } = useAuth();
  const { nameOf } = useWorkspaceMembers();
  const [period, setPeriod] = useState<TeamCasePeriod>('7d');
  const ready = !profileLoading && !!accountId;
  const w = useWidgetData(
    ready ? `team-cases:${accountId}:${period}:${refreshKey}` : null,
    async () => ({
      period,
      load: await loadTeamCases(
        createClient(),
        teamCasesSince(period, new Date())
      ),
    })
  );
  // Another period's figures are not stale data for this one.
  const load = w.data && w.data.period === period ? w.data.load : null;
  const table =
    load?.status === 'ok'
      ? buildTeamCaseTable(load.counts, nameOf, t('formerMember'))
      : null;

  return (
    <DashboardPanel
      title={t('title')}
      subtitle={t('subtitle')}
      icon={Briefcase}
      tone="sky"
      action={{ href: '/cases', label: t('action') }}
      loading={w.loading && !load}
      error={w.error && !load}
      onRetry={w.reload}
      className={className}
      aside={
        <div
          role="group"
          aria-label={t('periodLabel')}
          className="bg-muted/60 flex items-center gap-1 rounded-lg p-1"
        >
          {TEAM_CASE_PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={period === p}
              onClick={() => setPeriod(p)}
              className={cn(
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                period === p
                  ? 'bg-secondary text-secondary-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t(`periods.${p}`)}
            </button>
          ))}
        </div>
      }
    >
      {load?.status === 'not_migrated' ? (
        <PanelEmpty
          icon={DatabaseZap}
          title={t('notMigrated')}
          hint={t('notMigratedHint')}
        />
      ) : table && table.rows.length === 0 ? (
        <PanelEmpty icon={Briefcase} title={t('empty')} hint={t('emptyHint')} />
      ) : table ? (
        <div className="-mx-2 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('columns.member')}</TableHead>
                <TableHead className="text-end">
                  <span className="text-info font-mono">NEW</span>{' '}
                  {t('columns.opened')}
                </TableHead>
                <TableHead className="text-end">
                  <span className="text-success font-mono">SUB</span>{' '}
                  {t('columns.submitted')}
                </TableHead>
                <TableHead className="text-end">
                  {t('columns.openNew')}
                </TableHead>
                <TableHead className="text-end">
                  {t('columns.openSubmitted')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {table.rows.map((r) => (
                <TableRow key={r.agentId}>
                  <TableCell className="font-medium">{r.name}</TableCell>
                  <Num value={r.opened} strong />
                  <Num value={r.submitted} strong />
                  <Num value={r.openNew} />
                  <Num value={r.openSubmitted} />
                </TableRow>
              ))}
            </TableBody>
            {table.rows.length > 1 && (
              <TableFooter>
                <TableRow>
                  <TableCell>{t('total')}</TableCell>
                  <Num value={table.total.opened} strong />
                  <Num value={table.total.submitted} strong />
                  <Num value={table.total.openNew} />
                  <Num value={table.total.openSubmitted} />
                </TableRow>
              </TableFooter>
            )}
          </Table>
        </div>
      ) : null}
    </DashboardPanel>
  );
}

function Num({ value, strong = false }: { value: number; strong?: boolean }) {
  return (
    <TableCell
      className={cn(
        'text-end tabular-nums',
        value === 0 ? 'text-muted-foreground' : strong && 'font-semibold'
      )}
    >
      {value}
    </TableCell>
  );
}
