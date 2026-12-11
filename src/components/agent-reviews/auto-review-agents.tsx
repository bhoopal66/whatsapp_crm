'use client';

// The new agents of the automatic call reviews (413) with their scores,
// and, for an open one, the calls behind them. A call's report and
// recording are offered only to someone who can open that call; each
// comes from its own route, which checks again and logs the access. They
// stay in this screen's memory, never in a shared cache.

import { ChevronDown, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useState } from 'react';

import { AnalysisReport } from '@/components/call-analysis/analysis-report';
import { RecordingPlayer } from '@/components/contacts/recording-player';
import { Button } from '@/components/ui/button';
import type {
  AutoReviewAgent,
  AutoReviewCall,
} from '@/lib/agent-reviews/auto-types';
import {
  callOutcome,
  dayOfWindow,
  dubaiCallTime,
  dubaiDate,
  laterScore,
  outOfTen,
  sortAgents,
} from '@/lib/agent-reviews/auto-view';
import { reviewedTimelineCall } from '@/lib/agent-reviews/timeline-call';
import type { CallAnalysis } from '@/lib/call-analysis/report';
import { formatDuration } from '@/lib/pbx/call-report';

export function AgentList({
  agents,
  readAt,
  openAgent,
  onToggle,
}: {
  agents: AutoReviewAgent[];
  readAt: number;
  openAgent: string | null;
  onToggle: (id: string) => void;
}) {
  const t = useTranslations('AgentReviews.auto');
  if (agents.length === 0)
    return <p className="text-muted-foreground text-sm">{t('noAgents')}</p>;
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground text-xs">{t('lowestFirst')}</p>
      <ul className="space-y-2">
        {sortAgents(agents).map((a) => (
          <AgentRow
            key={a.user_id}
            agent={a}
            readAt={readAt}
            open={openAgent === a.user_id}
            onToggle={() => onToggle(a.user_id)}
          />
        ))}
      </ul>
    </div>
  );
}

function AgentRow({
  agent: a,
  readAt,
  open,
  onToggle,
}: {
  agent: AutoReviewAgent;
  readAt: number;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations('AgentReviews.auto');
  const tr = useTranslations('AgentReviews');
  const locale = useLocale();
  const id = useId();
  const day = dayOfWindow(a, readAt);
  const date = dubaiDate(a.joined_at, locale);
  return (
    <li className="bg-card-2 rounded-md">
      <button
        type="button"
        className="flex w-full items-center gap-2 p-3 text-start"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={onToggle}
      >
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1">
          <span className="min-w-0 flex-1 basis-48">
            <span className="block font-medium break-words">
              <bdi>{a.name ?? tr('unknownPerson')}</bdi>
            </span>
            <span className="text-muted-foreground block text-xs">
              {day === null
                ? t('joinedOver', { date })
                : t('joinedDay', { date, day })}
            </span>
          </span>
          <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
            {a.average === null ? (
              <span className="text-muted-foreground">{t('noScore')}</span>
            ) : (
              <>
                <span>
                  <span dir="ltr" className="text-sm font-semibold">
                    {outOfTen(a.average, 1)}
                  </span>{' '}
                  <span className="text-muted-foreground">
                    {t('calls', { count: a.reviewed })}
                  </span>
                </span>
                {a.recent_average !== null && (
                  <span className="text-muted-foreground">
                    {t('recent')}{' '}
                    <span dir="ltr">{outOfTen(a.recent_average, 1)}</span>
                  </span>
                )}
              </>
            )}
            {a.waiting > 0 && (
              <span className="text-muted-foreground">
                {t('agentWaiting', { count: a.waiting })}
              </span>
            )}
          </span>
        </span>
        <ChevronDown
          className={`text-muted-foreground size-4 shrink-0 ${open ? 'rotate-180' : ''}`}
          aria-hidden
        />
      </button>
      {open && (
        <div id={id} className="border-t p-3">
          <AgentCalls agentId={a.user_id} readAt={readAt} />
        </div>
      )}
    </li>
  );
}

/** Reads the calls again whenever the overview was (readAt), keeping the
 *  list, an open report and a playing recording where they are. */
function AgentCalls({ agentId, readAt }: { agentId: string; readAt: number }) {
  const t = useTranslations('AgentReviews.auto');
  const [calls, setCalls] = useState<AutoReviewCall[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch(
          `/api/agent-reviews/auto/${encodeURIComponent(agentId)}`,
          { cache: 'no-store' }
        );
        if (!res.ok) throw new Error('not loaded');
        const body = (await res.json()) as { calls: AutoReviewCall[] };
        if (!live) return;
        setCalls(body.calls);
        setFailed(false);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [agentId, readAt, attempt]);

  if (calls) return <CallList calls={calls} />;
  if (failed)
    return (
      <LoadFailed
        text={t('callsFailed')}
        onRetry={() => {
          setFailed(false);
          setAttempt((n) => n + 1);
        }}
      />
    );
  return <Loading text={t('callsLoading')} />;
}

export function CallList({ calls }: { calls: AutoReviewCall[] }) {
  const t = useTranslations('AgentReviews.auto');
  if (calls.length === 0)
    return <p className="text-muted-foreground text-sm">{t('noCalls')}</p>;
  return (
    <div className="space-y-2">
      {calls.some((c) => !c.can_open) && (
        <p className="text-muted-foreground text-xs">{t('scoresOnly')}</p>
      )}
      <ul className="divide-y">
        {calls.map((c, i) => (
          // A call without an id holds no state, so its place will do.
          <CallRow key={c.call_id ?? `${c.started_at}:${i}`} call={c} />
        ))}
      </ul>
    </div>
  );
}

function CallRow({ call: c }: { call: AutoReviewCall }) {
  const t = useTranslations('AgentReviews.auto');
  const tr = useTranslations('AgentReviews');
  const locale = useLocale();
  const [reportOpen, setReportOpen] = useState(false);
  const [playerOpen, setPlayerOpen] = useState(false);
  const outcome = callOutcome(c);
  const openId = c.can_open ? c.call_id : null;
  return (
    <li className="space-y-2 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>{dubaiCallTime(c.started_at, locale)}</span>
        <span className="text-muted-foreground text-xs">
          {tr(c.direction === 'outbound' ? 'outbound' : 'inbound')}
        </span>
        <span className="text-muted-foreground text-xs" dir="ltr">
          {formatDuration(c.talk_seconds)}
        </span>
        {outcome.kind === 'score' ? (
          <span className="font-semibold" dir="ltr">
            {outOfTen(outcome.score)}
          </span>
        ) : (
          <span className="text-muted-foreground">
            {outcome.kind === 'failed'
              ? t('states.failed', {
                  reason: outcome.reason
                    ? t(`failures.${outcome.reason}`)
                    : t('noReason'),
                })
              : outcome.kind === 'skipped'
                ? t('states.skipped', {
                    reason: outcome.reason
                      ? t(`skips.${outcome.reason}`)
                      : t('noReason'),
                  })
                : t(`states.${outcome.kind}`)}
          </span>
        )}
        {openId && (c.has_report || c.has_recording) && (
          <span className="ms-auto flex gap-2">
            {c.has_report && (
              <Button
                size="xs"
                variant="outline"
                aria-expanded={reportOpen}
                onClick={() => setReportOpen((v) => !v)}
              >
                {t('report')}
              </Button>
            )}
            {c.has_recording && (
              <Button
                size="xs"
                variant="outline"
                aria-expanded={playerOpen}
                onClick={() => setPlayerOpen((v) => !v)}
              >
                {t('listen')}
              </Button>
            )}
          </span>
        )}
      </div>
      {c.state === 'done' && !c.has_report && (
        <p className="text-muted-foreground text-xs">{t('reportGone')}</p>
      )}
      {openId && c.has_report && reportOpen && (
        <CallReport callId={openId} score={c.score} />
      )}
      {openId && c.has_recording && playerOpen && (
        <RecordingPlayer
          call={reviewedTimelineCall(openId, c)}
          dealId={null}
          autoStart
          showTranscript={false}
        />
      )}
    </li>
  );
}

type Report =
  'loading' | 'failed' | 'gone' | 'hidden' | 'unavailable' | CallAnalysis;

/** The call's saved report. Each opening is a logged read, so it is
 *  fetched when opened, never with the list or its refresh. */
function CallReport({
  callId,
  score,
}: {
  callId: string;
  score: number | null;
}) {
  const t = useTranslations('AgentReviews.auto');
  const tr = useTranslations('AgentReviews');
  const [report, setReport] = useState<Report>('loading');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    void (async () => {
      let next: Report = 'failed';
      try {
        const res = await fetch(
          `/api/pbx/calls/${encodeURIComponent(callId)}/analysis`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ run: false }),
          }
        );
        if (res.status === 409) next = 'unavailable';
        else if (res.status === 403 || res.status === 404) next = 'hidden';
        else if (res.ok) {
          const body = (await res.json()) as
            { status: 'done'; analysis: CallAnalysis } | { status: 'none' };
          next = body.status === 'done' ? body.analysis : 'gone';
        }
      } catch {
        // stays 'failed'
      }
      if (live) setReport(next);
    })();
    return () => {
      live = false;
    };
  }, [callId, attempt]);

  if (report === 'loading') return <Loading text={tr('reportLoading')} />;
  if (report === 'failed')
    return (
      <LoadFailed
        text={t('reportFailed')}
        onRetry={() => {
          setReport('loading');
          setAttempt((n) => n + 1);
        }}
      />
    );
  if (typeof report === 'string')
    return (
      <p className="text-muted-foreground text-xs">
        {report === 'gone'
          ? t('reportGone')
          : tr(report === 'hidden' ? 'reportHidden' : 'reportUnavailable')}
      </p>
    );
  return <ReportBody report={report} score={score} />;
}

export function ReportBody({
  report,
  score,
}: {
  report: CallAnalysis;
  score: number | null;
}) {
  const t = useTranslations('AgentReviews.auto');
  const later = laterScore(report.coaching, score);
  return (
    <div className="bg-card space-y-3 rounded-md border p-3">
      {later !== null && score !== null && (
        <p className="text-muted-foreground text-xs">
          {t('laterScore', { report: later, score })}
        </p>
      )}
      <AnalysisReport
        insights={report.insights}
        coaching={report.coaching}
        coachingNote={false}
      />
    </div>
  );
}

function Loading({ text }: { text: string }) {
  return (
    <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <Loader2 className="size-3 animate-spin" aria-hidden />
      {text}
    </p>
  );
}

function LoadFailed({ text, onRetry }: { text: string; onRetry: () => void }) {
  const t = useTranslations('AgentReviews.auto');
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-destructive text-xs" role="alert">
        {text}
      </p>
      <Button size="xs" variant="outline" onClick={onRetry}>
        {t('tryAgain')}
      </Button>
    </div>
  );
}
