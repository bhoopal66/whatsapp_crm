'use client';

// Agent work (428, docs/agents/agent-work.md): what agents propose for a
// person to approve. "For me" lists what is assigned to me; "My team"
// (team leader and up) what RLS gives me beyond that. Each row says who
// proposed it, on which case, what it would do, why, and how long is
// left; Approve runs it at once as me through the assistant safety
// gate, Reject drops it. A 'suggest' tool shows no Approve: the person
// makes the change by hand. An approval I made whose run the gate
// stopped before anything ran stays 'approved' and offers Run again
// (POST …/run) until it expires. The API decides; this screen only
// offers.

import { Bot, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';

import { EmptyState } from '@/components/dashboard/empty-state';
import { ErrorState } from '@/components/dashboard/error-state';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import {
  failureKey,
  proposalHref,
  proposalRecordKind,
  runAgainState,
  timeLeft,
  type ProposalAction,
  type ProposalScope,
  type ProposalStatus,
} from '@/lib/agent-work/view';

export interface ProposalItem {
  id: string;
  agent: string;
  agentLabel: string;
  tool: string;
  case_id: string | null;
  case_ref: string | null;
  action: ProposalAction;
  /** A meeting's task: the action item's words, read through my access; null when I cannot read them. */
  item_text?: string | null;
  /** A flow's failures: the flow's name, read through my access; null when I cannot read it. */
  flow_name?: string | null;
  reason: string;
  status: ProposalStatus;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  /** I decided it (an approved one I may run again); never who did. */
  decidedByMe: boolean;
  error_code: string | null;
  canApprove: boolean;
}

/** What a decision answered, as this screen says it under the row. */
type Notice =
  | { kind: 'executed' | 'rejected' | 'refused' }
  | { kind: 'failed'; code: string }
  | { kind: 'error'; code: string }
  | { kind: 'runExecuted' | 'runRefused' }
  | { kind: 'runFailed'; code: string }
  | { kind: 'runError'; code: string };

const DECIDE_ERRORS = new Set([
  'AGENT_PROPOSAL_INVALID',
  'AGENT_PROPOSAL_NOT_ALLOWED',
  'AGENT_PROPOSAL_DECIDED',
  'AGENT_PROPOSAL_EXPIRED',
  'AGENT_TRUST_SUGGEST',
]);

const RUN_ERRORS = new Set([
  'NOT_FOUND',
  'NOT_DECIDER',
  'NOT_APPROVED',
  'NOT_EXECUTABLE',
  'TRUST_SUGGEST',
  'UNAVAILABLE',
]);

export function AgentWorkView() {
  const t = useTranslations('AgentWork');
  const { accountRole } = useAuth();
  const canSeeTeam = accountRole
    ? hasMinRole(accountRole, 'team_leader')
    : false;
  const [scope, setScope] = useState<ProposalScope>('mine');

  return (
    <div className="mx-auto max-w-4xl space-y-4 p-4">
      <p className="text-muted-foreground text-sm">{t('intro')}</p>
      {canSeeTeam ? (
        <Tabs
          value={scope}
          onValueChange={(v) => setScope(v === 'team' ? 'team' : 'mine')}
        >
          <TabsList>
            <TabsTrigger value="mine">{t('tabs.mine')}</TabsTrigger>
            <TabsTrigger value="team">{t('tabs.team')}</TabsTrigger>
          </TabsList>
        </Tabs>
      ) : null}
      <ProposalList key={scope} scope={scope} />
    </div>
  );
}

function ProposalList({ scope }: { scope: ProposalScope }) {
  const t = useTranslations('AgentWork');
  const [items, setItems] = useState<ProposalItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [notices, setNotices] = useState<Record<string, Notice>>({});
  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch(`/api/agent-work/proposals?scope=${scope}`, {
          cache: 'no-store',
        });
        if (!live) return;
        if (!res.ok) {
          setError(res.status === 403 ? t('noAccess') : t('loadFailed'));
          return;
        }
        const body = (await res.json()) as { proposals: ProposalItem[] };
        if (!live) return;
        setError(null);
        setItems(body.proposals);
      } catch {
        if (live) setError(t('loadFailed'));
      }
    })();
    return () => {
      live = false;
    };
  }, [scope, version, t]);

  const decide = async (id: string, approve: boolean) => {
    setBusy(id);
    let notice: Notice = { kind: 'error', code: 'FAILED' };
    try {
      const res = await fetch(
        `/api/agent-work/proposals/${encodeURIComponent(id)}/decide`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approve }),
        }
      );
      const body = (await res.json().catch(() => ({}))) as {
        status?: string;
        code?: string;
        run?: { status?: string; code?: string; errorCode?: string };
      };
      if (!res.ok) {
        notice = {
          kind: 'error',
          code:
            body.code && DECIDE_ERRORS.has(body.code) ? body.code : 'FAILED',
        };
      } else if (body.status === 'rejected') {
        notice = { kind: 'rejected' };
      } else if (body.run?.status === 'executed') {
        notice = { kind: 'executed' };
      } else if (body.run?.status === 'failed') {
        notice = { kind: 'failed', code: body.run.errorCode ?? 'FAILED' };
      } else if (body.run?.code === 'TRUST_SUGGEST') {
        // Lowered to suggest after the approval: nothing ran.
        notice = { kind: 'runError', code: 'TRUST_SUGGEST' };
      } else {
        notice = { kind: 'refused' };
      }
    } catch {
      // stays FAILED
    }
    setNotices((n) => ({ ...n, [id]: notice }));
    setBusy(null);
    reload();
  };

  const runAgain = async (id: string) => {
    setBusy(id);
    let notice: Notice = { kind: 'runError', code: 'FAILED' };
    try {
      const res = await fetch(
        `/api/agent-work/proposals/${encodeURIComponent(id)}/run`,
        { method: 'POST' }
      );
      const body = (await res.json().catch(() => ({}))) as {
        code?: string;
        run?: { status?: string; errorCode?: string };
      };
      if (!res.ok) {
        notice = {
          kind: 'runError',
          code: body.code && RUN_ERRORS.has(body.code) ? body.code : 'FAILED',
        };
      } else if (body.run?.status === 'executed') {
        notice = { kind: 'runExecuted' };
      } else if (body.run?.status === 'failed') {
        notice = { kind: 'runFailed', code: body.run.errorCode ?? 'FAILED' };
      } else {
        notice = { kind: 'runRefused' };
      }
    } catch {
      // stays FAILED
    }
    setNotices((n) => ({ ...n, [id]: notice }));
    setBusy(null);
    reload();
  };

  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!items)
    return (
      <div className="text-muted-foreground flex items-center justify-center py-16 text-sm">
        <Loader2 className="me-2 h-4 w-4 animate-spin" /> {t('loading')}
      </div>
    );
  if (items.length === 0)
    return (
      <EmptyState
        icon={Bot}
        title={t(`empty.${scope}.title`)}
        hint={t(`empty.${scope}.hint`)}
      />
    );

  const open = items.filter((p) => p.status === 'proposed');
  const decided = items.filter((p) => p.status !== 'proposed');
  return (
    <div className="space-y-6">
      {open.length > 0 ? (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">{t('openHeading')}</h2>
          {open.map((p) => (
            <ProposalRow
              key={p.id}
              p={p}
              busy={busy === p.id}
              disabled={busy !== null}
              notice={notices[p.id]}
              onDecide={decide}
              onRun={runAgain}
            />
          ))}
        </section>
      ) : null}
      {decided.length > 0 ? (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">{t('recentHeading')}</h2>
          {decided.map((p) => (
            <ProposalRow
              key={p.id}
              p={p}
              busy={busy === p.id}
              disabled={busy !== null}
              notice={notices[p.id]}
              onDecide={decide}
              onRun={runAgain}
            />
          ))}
        </section>
      ) : null}
    </div>
  );
}

function ProposalRow({
  p,
  busy,
  disabled,
  notice,
  onDecide,
  onRun,
}: {
  p: ProposalItem;
  busy: boolean;
  disabled: boolean;
  notice: Notice | undefined;
  onDecide: (id: string, approve: boolean) => void;
  onRun: (id: string) => void;
}) {
  const t = useTranslations('AgentWork');
  const locale = useLocale();
  const isOpen = p.status === 'proposed';
  // Approved by me, but not run: the gate stopped it before anything ran.
  // Once its tool is lowered to suggest it can no longer run at all.
  const runAgain = runAgainState(p);
  const href = proposalHref(p);
  const record = proposalRecordKind(p);
  const left = timeLeft(p.expires_at, new Date());
  const when = (iso: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));

  return (
    <div className="bg-card space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="font-medium">{p.agentLabel}</span>
        {href ? (
          <Link href={href} className="text-primary hover:underline">
            {record === 'case'
              ? p.case_ref
                ? t('caseRef', { ref: p.case_ref })
                : t('openCase')
              : record === 'meeting'
                ? t('openMeeting')
                : record === 'flow'
                  ? t('openFlow')
                  : t('openRoom')}
          </Link>
        ) : null}
        <span className="text-muted-foreground ms-auto text-xs">
          {isOpen
            ? left.unit === 'expired'
              ? t('status.expired')
              : t(`timeLeft.${left.unit}`, { n: left.n })
            : t(`status.${p.status}`)}
          {!isOpen && p.decided_at ? ` · ${when(p.decided_at)}` : null}
        </span>
      </div>
      <p className="text-sm">
        <ActionText p={p} />
      </p>
      <p className="text-muted-foreground text-sm">
        {t('reason', { reason: p.reason })}
      </p>
      {p.status === 'failed' && p.error_code ? (
        <p className="text-destructive text-xs">
          {t('failedReason', {
            reason: t(failureKey(p.error_code, p.action)),
          })}
        </p>
      ) : null}
      {isOpen ? (
        <div className="flex flex-wrap items-center gap-2">
          {p.canApprove ? (
            <Button
              size="sm"
              onClick={() => onDecide(p.id, true)}
              disabled={disabled}
            >
              {busy ? <Loader2 className="me-1 h-4 w-4 animate-spin" /> : null}
              {t('approve')}
            </Button>
          ) : (
            <span
              className="bg-card-2 text-muted-foreground rounded-md border px-2 py-0.5 text-xs"
              title={t('suggestionHint')}
            >
              {t('suggestionOnly')}
            </span>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => onDecide(p.id, false)}
            disabled={disabled}
          >
            {t('reject')}
          </Button>
        </div>
      ) : null}
      {runAgain === 'run' ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => onRun(p.id)} disabled={disabled}>
            {busy ? <Loader2 className="me-1 h-4 w-4 animate-spin" /> : null}
            {t('runAgain')}
          </Button>
          <span className="text-muted-foreground text-xs">
            {t('runAgainHint')}
          </span>
        </div>
      ) : runAgain === 'suggest' ? (
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="bg-card-2 text-muted-foreground rounded-md border px-2 py-0.5 text-xs"
            title={t('suggestionHint')}
          >
            {t('suggestionOnly')}
          </span>
        </div>
      ) : null}
      {notice ? <NoticeLine notice={notice} action={p.action} /> : null}
    </div>
  );
}

function ActionText({ p }: { p: ProposalItem }) {
  const t = useTranslations('AgentWork');
  const { action } = p;
  switch (action.kind) {
    case 'move_stage':
      return <>{t('action.moveStage', { from: action.from, to: action.to })}</>;
    case 'add_note':
      return <>{t('action.addNote', { note: action.note })}</>;
    case 'create_task':
      return action.dueAt ? (
        <>
          {t('action.createTaskDue', {
            title: action.title,
            due: new Date(action.dueAt),
          })}
        </>
      ) : (
        <>{t('action.createTask', { title: action.title })}</>
      );
    case 'build_file':
      return <>{t('action.buildFile')}</>;
    case 'summarise_room':
      return <>{t('action.summariseRoom')}</>;
    case 'meeting_task':
      return p.item_text ? (
        <>
          {t('action.meetingTask', {
            n: action.itemIndex + 1,
            task: p.item_text,
          })}
        </>
      ) : (
        <>{t('action.meetingTaskUnread', { n: action.itemIndex + 1 })}</>
      );
    case 'flow_failure':
      return p.flow_name ? (
        <>{t('action.flowFailure', { name: p.flow_name })}</>
      ) : (
        <>{t('action.flowFailureUnread')}</>
      );
    default:
      return <>{t('action.other')}</>;
  }
}

function NoticeLine({
  notice,
  action,
}: {
  notice: Notice;
  action: ProposalAction;
}) {
  const t = useTranslations('AgentWork');
  switch (notice.kind) {
    case 'executed':
      return <p className="text-success text-sm">{t('notice.executed')}</p>;
    case 'rejected':
      return (
        <p className="text-muted-foreground text-sm">{t('notice.rejected')}</p>
      );
    case 'refused':
      return <p className="text-warning text-sm">{t('notice.refused')}</p>;
    case 'failed':
    case 'runFailed':
      return (
        <p className="text-destructive text-sm">
          {t('notice.failed', {
            reason: t(failureKey(notice.code, action)),
          })}
        </p>
      );
    case 'error':
      return (
        <p className="text-destructive text-sm" role="alert">
          {t(`errors.${notice.code}`)}
        </p>
      );
    case 'runExecuted':
      return <p className="text-success text-sm">{t('notice.runExecuted')}</p>;
    case 'runRefused':
      return <p className="text-warning text-sm">{t('notice.runRefused')}</p>;
    case 'runError':
      return (
        <p className="text-destructive text-sm" role="alert">
          {t(`runErrors.${notice.code}`)}
        </p>
      );
  }
}
