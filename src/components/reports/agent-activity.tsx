'use client';

import { Bot, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';

import { EmptyState } from '@/components/dashboard/empty-state';
import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  AGENT_ACTIVITY_PERIODS,
  AGENT_ACTIVITY_ROW_CAP,
  isKnownAgentTool,
  type AgentAction,
  type AgentActionStatus,
  type AgentActivityPeriod,
  type AgentActivitySummary,
} from '@/lib/reports/agent-activity';
import { cn } from '@/lib/utils';

interface Loaded {
  period: AgentActivityPeriod;
  actions: AgentAction[];
  summary: AgentActivitySummary;
  truncated: boolean;
}

const STATUS_CHIP: Record<AgentActionStatus, string> = {
  done: 'bg-success-soft text-success',
  confirmed: 'bg-info-soft text-info',
  proposed: 'bg-warning-soft text-warning',
  declined: 'bg-muted text-muted-foreground',
  expired: 'bg-muted text-muted-foreground',
  failed: 'bg-destructive-soft text-destructive',
  blocked: 'bg-destructive-soft text-destructive',
};

const SUMMARY_KEYS: Array<keyof AgentActivitySummary> = [
  'proposed',
  'approved',
  'declined',
  'done',
  'failed',
  'blocked',
];

/**
 * Reports → Agent activity: one line per Assistant action, newest first
 * (`lib/reports/agent-activity.ts`). Who asked, what they decided, and
 * whether it ran; the audit keeps no message text, so neither does this.
 */
export function AgentActivity() {
  const t = useTranslations('AgentActivity');
  const locale = useLocale();
  const { nameOf } = useWorkspaceMembers();
  const [period, setPeriod] = useState<AgentActivityPeriod>('7d');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async (p: AgentActivityPeriod) => {
    const mine = ++seq.current;
    setFailed(false);
    try {
      const res = await fetch(`/api/reports/agent-activity?period=${p}`, {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as Omit<Loaded, 'period'>;
      if (mine === seq.current) setLoaded({ ...body, period: p });
    } catch {
      if (mine === seq.current) setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load(period);
  }, [load, period]);

  // Another period's rows are not this period's.
  const data = loaded?.period === period ? loaded : null;
  const when = (iso: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  const person = (id: string | null) =>
    id ? (nameOf(id) ?? t('unknownPerson')) : t('system');
  const tool = (name: string | null) =>
    isKnownAgentTool(name) ? t(`tools.${name}`) : (name ?? '—');

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <p className="text-muted-foreground max-w-2xl text-sm">{t('intro')}</p>
        <div
          role="group"
          aria-label={t('periodLabel')}
          className="bg-muted/60 flex shrink-0 items-center gap-1 self-start rounded-lg p-1"
        >
          {AGENT_ACTIVITY_PERIODS.map((p) => (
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
      </div>

      {failed && !data ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-destructive text-sm">{t('loadFailed')}</p>
          <Button variant="outline" size="sm" onClick={() => void load(period)}>
            {t('retry')}
          </Button>
        </div>
      ) : !data ? (
        <p
          className="text-muted-foreground flex items-center gap-2 text-sm"
          aria-busy="true"
        >
          <Loader2 className="size-4 animate-spin" aria-hidden />
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {SUMMARY_KEYS.map((k) => (
              <div key={k} className="bg-card rounded-xl border p-3">
                <dt className="text-muted-foreground text-xs">
                  {t(`summary.${k}`)}
                </dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums">
                  {data.summary[k]}
                </dd>
              </div>
            ))}
          </dl>

          {data.actions.length === 0 ? (
            <EmptyState
              icon={Bot}
              title={t('emptyTitle')}
              hint={t('emptyHint')}
            />
          ) : (
            <div className="bg-card overflow-x-auto rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('columns.when')}</TableHead>
                    <TableHead>{t('columns.person')}</TableHead>
                    <TableHead>{t('columns.action')}</TableHead>
                    <TableHead>{t('columns.outcome')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.actions.map((a) => (
                    <TableRow key={a.key} className="align-top">
                      <TableCell className="text-muted-foreground text-xs whitespace-nowrap">
                        {when(a.at)}
                      </TableCell>
                      <TableCell className="font-medium">
                        {person(a.userId)}
                      </TableCell>
                      <TableCell>{tool(a.tool)}</TableCell>
                      <TableCell className="whitespace-normal">
                        <span
                          className={cn(
                            'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
                            STATUS_CHIP[a.status]
                          )}
                        >
                          {t(`status.${a.status}`)}
                        </span>
                        <span className="text-muted-foreground mt-1 block text-xs">
                          {a.status === 'blocked' && a.reason
                            ? t('reason', { reason: a.reason })
                            : a.approved
                              ? [
                                  t('approvedBy', { name: person(a.userId) }),
                                  a.edited ? t('edited') : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')
                              : !a.needsApproval
                                ? t('readOnly')
                                : null}
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {data.truncated && (
            <p className="text-muted-foreground text-center text-xs">
              {t('truncated', { count: AGENT_ACTIVITY_ROW_CAP })}
            </p>
          )}
        </>
      )}
    </div>
  );
}
