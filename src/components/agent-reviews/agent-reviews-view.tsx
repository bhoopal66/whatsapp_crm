'use client';

// Agent reviews (migration 403, docs/agent-reviews.md). A team leader
// sees the new agents of their teams (first 30 days), picks up to three
// of an agent's calls or chats from that window, may ask the AI for its
// report, scores it out of 10, adds notes and saves: final, no edit, no
// delete. HR roles, admins and owners see every review, read-only. The
// agent sees nothing. What comes back is RLS's call; this screen only
// offers what the API answers. A review's AI report is fetched when the
// review is opened, and only someone who can open that call or chat gets
// it; it stays in this screen's memory, never in a shared cache.

import {
  ClipboardCheck,
  Loader2,
  MessageCircle,
  Phone,
  Sparkles,
  UserPlus,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';

import { AnalysisReport } from '@/components/call-analysis/analysis-report';
import { RecordingPlayer } from '@/components/contacts/recording-player';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  type AgentReview,
  type AgentReviewReport,
  type CandidateCall,
  type Candidates,
  type NewAgent,
  REVIEW_NOTES_MAX,
  REVIEWS_PER_AGENT,
  type ReviewAccess,
} from '@/lib/agent-reviews/types';
import type { CallAnalysis } from '@/lib/call-analysis/report';
import type { TimelineCall } from '@/lib/pbx/timeline';

interface Loaded {
  access: ReviewAccess;
  newAgents: NewAgent[];
  reviews: AgentReview[];
  names: Record<string, string | null>;
  /** When it was read: the "days left" count is from then. */
  loadedAt: number;
}

type Pick = { kind: 'call' | 'chat'; id: string };

/** A review's report as this screen holds it, by review id. */
type ReportState = 'loading' | 'error' | AgentReviewReport;

const DAY_MS = 86_400_000;

/** A candidate call in the shape the recording player takes. */
function timelineCall(c: CandidateCall): TimelineCall {
  return {
    id: c.id,
    direction: c.direction,
    status: c.status ?? 'answered',
    startedAt: c.happened_at,
    answeredAt: null,
    ringSeconds: null,
    talkSeconds: c.talk_seconds,
    userId: null,
    userName: null,
    disposition: null,
    notes: null,
    recordingState: c.recording_state ?? 'fetched',
  };
}

function useWhen() {
  const locale = useLocale();
  return (iso: string, withTime = true) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      ...(withTime ? { timeStyle: 'short' } : {}),
    }).format(new Date(iso));
}

function ScoreBadge({ label, score }: { label: string; score: number }) {
  return (
    <span className="bg-card rounded-md border px-1.5 py-0.5 text-xs">
      {label} <span className="font-semibold">{score}/10</span>
    </span>
  );
}

export function AgentReviewsView() {
  const t = useTranslations('AgentReviews');
  const when = useWhen();
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<NewAgent | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [reports, setReports] = useState<Record<string, ReportState>>({});

  // Once per review; a failed fetch is tried again on the next expand.
  const loadReport = async (id: string) => {
    setReports((m) => ({ ...m, [id]: 'loading' }));
    let next: ReportState = 'error';
    try {
      const res = await fetch(
        `/api/agent-reviews/${encodeURIComponent(id)}/report`,
        { cache: 'no-store' }
      );
      if (res.ok) {
        const body = (await res.json()) as AgentReviewReport;
        if (
          body.status === 'ok' ||
          body.status === 'none' ||
          body.status === 'hidden' ||
          body.status === 'unavailable'
        )
          next = body;
      }
    } catch {
      // stays 'error'
    }
    setReports((m) => ({ ...m, [id]: next }));
  };
  const toggle = (id: string) => {
    if (open === id) {
      setOpen(null);
      return;
    }
    setOpen(id);
    const known = reports[id];
    if (known === undefined || known === 'error') void loadReport(id);
  };

  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch('/api/agent-reviews', { cache: 'no-store' });
        if (!live) return;
        if (!res.ok) {
          setError(res.status === 403 ? t('noAccess') : t('loadFailed'));
          return;
        }
        const body = (await res.json()) as Omit<Loaded, 'loadedAt'>;
        if (!live) return;
        setError(null);
        setData({ ...body, loadedAt: Date.now() });
      } catch {
        if (live) setError(t('loadFailed'));
      }
    })();
    return () => {
      live = false;
    };
  }, [t, version]);

  if (error) return <p className="text-destructive p-4 text-sm">{error}</p>;
  if (!data)
    return (
      <div className="flex justify-center p-8">
        <Loader2 className="text-muted-foreground size-5 animate-spin" />
      </div>
    );

  const name = (id: string) => data.names[id] ?? t('unknownPerson');
  const daysLeft = (a: NewAgent) =>
    Math.max(
      0,
      Math.ceil((new Date(a.window_ends_at).getTime() - data.loadedAt) / DAY_MS)
    );

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4">
      <p className="text-muted-foreground text-sm">
        {data.access.can_review ? t('introLeader') : t('introViewer')}
      </p>

      <section className="space-y-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <UserPlus className="size-4" aria-hidden />
          {t('newAgents')}
        </h2>
        {data.newAgents.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('noNewAgents')}</p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {data.newAgents.map((a) => (
              <div
                key={a.user_id}
                className="bg-card space-y-2 rounded-lg border p-3"
              >
                <div>
                  <p className="font-medium" dir="auto">
                    {a.name ?? t('unknownPerson')}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {t('joined', { when: when(a.joined_at, false) })} ·{' '}
                    {t('daysLeft', { days: daysLeft(a) })}
                  </p>
                </div>
                <p className="text-sm">
                  {t('reviewed', {
                    done: a.reviews,
                    total: REVIEWS_PER_AGENT,
                  })}
                </p>
                {a.can_review && a.reviews < REVIEWS_PER_AGENT && (
                  <Button size="sm" onClick={() => setReviewing(a)}>
                    <ClipboardCheck className="size-4" />
                    {t('reviewConversation')}
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {reviewing && (
        <ReviewComposer
          // A fresh composer per agent: nothing carries over from another.
          key={reviewing.user_id}
          agent={reviewing}
          onClose={() => setReviewing(null)}
          onSaved={() => {
            setReviewing(null);
            setVersion((v) => v + 1);
          }}
        />
      )}

      <section className="space-y-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <ClipboardCheck className="size-4" aria-hidden />
          {t('reviews')}
        </h2>
        {data.reviews.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('noReviews')}</p>
        ) : (
          <ul className="space-y-2">
            {data.reviews.map((r) => (
              <li key={r.id} className="bg-card rounded-lg border">
                <button
                  type="button"
                  className="flex w-full flex-wrap items-center gap-2 p-3 text-start"
                  aria-expanded={open === r.id}
                  onClick={() => toggle(r.id)}
                >
                  {r.kind === 'call' ? (
                    <Phone className="size-4 shrink-0" aria-hidden />
                  ) : (
                    <MessageCircle className="size-4 shrink-0" aria-hidden />
                  )}
                  <span className="font-medium" dir="auto">
                    {name(r.agent_id)}
                  </span>
                  <span className="text-muted-foreground text-xs">
                    {t(r.kind === 'call' ? 'callOn' : 'chatOn', {
                      when: when(r.happened_at),
                    })}
                  </span>
                  <span className="ms-auto flex flex-wrap gap-1">
                    <ScoreBadge
                      label={t('leaderScore')}
                      score={r.reviewer_score}
                    />
                    {r.ai_score != null && (
                      <ScoreBadge label={t('aiScore')} score={r.ai_score} />
                    )}
                  </span>
                </button>
                {open === r.id && (
                  <div className="space-y-3 border-t p-3">
                    <p className="text-muted-foreground text-xs">
                      {t('reviewedBy', {
                        name: name(r.reviewer_id),
                        when: when(r.created_at),
                      })}
                    </p>
                    {r.reviewer_notes && (
                      <div>
                        <p className="text-muted-foreground text-xs font-medium">
                          {t('notes')}
                        </p>
                        <p className="text-sm whitespace-pre-wrap" dir="auto">
                          {r.reviewer_notes}
                        </p>
                      </div>
                    )}
                    <ReviewReport
                      report={reports[r.id]}
                      wordsRemovedAt={r.words_removed_at}
                    />
                    <p className="text-muted-foreground text-xs">
                      {t('final')}
                    </p>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** A review's AI report, as the report route answered it. */
function ReviewReport({
  report,
  wordsRemovedAt,
}: {
  report: ReportState | undefined;
  wordsRemovedAt: string | null;
}) {
  const t = useTranslations('AgentReviews');
  const when = useWhen();
  if (report === undefined || report === 'loading')
    return (
      <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
        <Loader2 className="size-3 animate-spin" aria-hidden />
        {t('reportLoading')}
      </p>
    );
  if (report === 'error')
    return <p className="text-destructive text-xs">{t('reportFailed')}</p>;
  if (report.status === 'hidden')
    return (
      <p className="text-muted-foreground text-xs italic">
        {t('reportHidden')}
      </p>
    );
  if (report.status === 'unavailable')
    return (
      <p className="text-muted-foreground text-xs italic">
        {t('reportUnavailable')}
      </p>
    );
  if (report.status === 'ok')
    return (
      <div className="bg-card-2 space-y-3 rounded-md p-2">
        <AnalysisReport
          insights={report.insights}
          coaching={report.ai_coaching}
          coachingNote={false}
        />
      </div>
    );
  return (
    <p className="text-muted-foreground text-xs italic">
      {wordsRemovedAt
        ? t('wordsRemoved', { when: when(wordsRemovedAt, false) })
        : t('noAiReport')}
    </p>
  );
}

function ReviewComposer({
  agent,
  onClose,
  onSaved,
}: {
  agent: NewAgent;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('AgentReviews');
  const tc = useTranslations('ChatAssist');
  const locale = useLocale();
  const when = useWhen();
  const [candidates, setCandidates] = useState<Candidates | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pick, setPick] = useState<Pick | null>(null);
  const [analysing, setAnalysing] = useState(false);
  const [analysis, setAnalysis] = useState<{
    analysis: CallAnalysis;
    pass: string;
  } | null>(null);
  const [score, setScore] = useState<number | null>(null);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The conversation an analysis was asked for: a late answer about
  // another one is dropped, never shown under the current pick.
  const asked = useRef<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch(
          `/api/agent-reviews/candidates?agentId=${encodeURIComponent(agent.user_id)}`,
          { cache: 'no-store' }
        );
        if (!live) return;
        if (!res.ok) {
          setLoadError(t('candidatesFailed'));
          return;
        }
        setCandidates((await res.json()) as Candidates);
      } catch {
        if (live) setLoadError(t('candidatesFailed'));
      }
    })();
    return () => {
      live = false;
    };
  }, [agent.user_id, t]);

  const choose = (p: Pick) => {
    asked.current = null;
    setAnalysing(false);
    setPick(p);
    setAnalysis(null);
    setError(null);
  };

  const analyse = async () => {
    if (!pick) return;
    const key = `${pick.kind}:${pick.id}`;
    asked.current = key;
    setAnalysing(true);
    setError(null);
    try {
      const res = await fetch('/api/agent-reviews/analyse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: agent.user_id,
          kind: pick.kind,
          targetId: pick.id,
          locale,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        analysis?: CallAnalysis;
        pass?: string;
        code?: string;
      };
      if (asked.current !== key) return;
      if (!res.ok || !data.analysis || !data.pass) {
        setError(
          data.code === 'chat_assist_off'
            ? tc('errors.off')
            : data.code === 'ai_not_configured'
              ? tc('errors.noAi')
              : res.status === 409
                ? t('cannotRead')
                : res.status === 429
                  ? tc('errors.busy')
                  : tc('errors.failed')
        );
        return;
      }
      setAnalysis({ analysis: data.analysis, pass: data.pass });
    } catch {
      if (asked.current === key) setError(tc('errors.failed'));
    } finally {
      if (asked.current === key) setAnalysing(false);
    }
  };

  const save = async () => {
    if (!pick || score == null) return;
    if (!window.confirm(t('confirmSave'))) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/agent-reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: agent.user_id,
          kind: pick.kind,
          targetId: pick.id,
          reviewerScore: score,
          notes,
          ...(analysis
            ? { analysis: analysis.analysis, pass: analysis.pass }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { code?: string };
      if (!res.ok) {
        const known = [
          'quota_reached',
          'already_reviewed',
          'not_new_agent',
          'bad_analysis',
          'transcript_gone',
          'recording_unavailable',
        ];
        setError(
          data.code && known.includes(data.code)
            ? t(`refusals.${data.code}`)
            : t('saveFailed')
        );
        return;
      }
      onSaved();
    } catch {
      setError(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  // The picked call, when it is one: its player, and whether the AI can
  // read it (412: a call without a transcript is listened to and scored).
  const pickedCall =
    pick?.kind === 'call'
      ? (candidates?.calls.find((c) => c.id === pick.id) ?? null)
      : null;

  const items: (Pick & { at: string; label: string; detail: string })[] =
    candidates
      ? [
          ...candidates.calls.map((c) => ({
            kind: 'call' as const,
            id: c.id,
            at: c.happened_at,
            label: t('callOn', { when: when(c.happened_at) }),
            detail: [
              t(c.direction === 'outbound' ? 'outbound' : 'inbound'),
              c.talk_seconds
                ? t('minutes', {
                    minutes: Math.max(1, Math.round(c.talk_seconds / 60)),
                  })
                : null,
              c.has_transcript === false ? t('recordingOnly') : null,
            ]
              .filter(Boolean)
              .join(' · '),
          })),
          ...candidates.chats.map((c) => ({
            kind: 'chat' as const,
            id: c.id,
            at: c.happened_at,
            label: t('chatOn', { when: when(c.happened_at) }),
            detail: t('agentMessages', { count: c.agent_messages }),
          })),
        ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      : [];

  return (
    <section className="bg-card space-y-3 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold" dir="auto">
          {t('reviewing', { name: agent.name ?? t('unknownPerson') })}
        </h2>
        <Button size="xs" variant="ghost" className="ms-auto" onClick={onClose}>
          {t('cancel')}
        </Button>
      </div>

      <div>
        <p className="text-muted-foreground mb-1 text-xs font-medium">
          {t('pickConversation')}
        </p>
        {loadError ? (
          <p className="text-destructive text-sm">{loadError}</p>
        ) : !candidates ? (
          <Loader2 className="text-muted-foreground size-4 animate-spin" />
        ) : items.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('noCandidates')}</p>
        ) : (
          <ul className="max-h-64 space-y-1 overflow-y-auto">
            {items.map((c) => (
              <li key={`${c.kind}:${c.id}`}>
                <label className="hover:bg-card-2 flex cursor-pointer items-center gap-2 rounded-md p-1.5 text-sm">
                  <input
                    type="radio"
                    name="agent-review-pick"
                    checked={pick?.id === c.id}
                    disabled={analysing || saving}
                    onChange={() => choose({ kind: c.kind, id: c.id })}
                  />
                  {c.kind === 'call' ? (
                    <Phone className="size-3.5 shrink-0" aria-hidden />
                  ) : (
                    <MessageCircle className="size-3.5 shrink-0" aria-hidden />
                  )}
                  <span>{c.label}</span>
                  <span className="text-muted-foreground text-xs">
                    {c.detail}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </div>

      {pick && (
        <>
          {pickedCall && (
            <div className="space-y-1">
              <p className="text-muted-foreground text-xs font-medium">
                {t('listen')}
              </p>
              <RecordingPlayer
                key={pickedCall.id}
                call={timelineCall(pickedCall)}
                dealId={null}
                showTranscript={false}
              />
            </div>
          )}
          <div className="space-y-2">
            {pickedCall && !pickedCall.has_transcript ? (
              <p className="text-muted-foreground text-xs">
                {t('noTranscriptNote')}
              </p>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={analysing}
                onClick={() => void analyse()}
              >
                {analysing ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Sparkles className="size-4" />
                )}
                {analysis ? t('analyseAgain') : t('analyse')}
              </Button>
            )}
            {analysis && (
              <div className="bg-card-2 space-y-3 rounded-md p-2">
                <AnalysisReport
                  insights={analysis.analysis.insights}
                  coaching={analysis.analysis.coaching}
                  coachingNote={false}
                />
                <p className="text-muted-foreground text-xs">
                  {t('aiFootnote')}
                </p>
              </div>
            )}
          </div>

          <div className="space-y-1">
            <p className="text-muted-foreground text-xs font-medium">
              {t('yourScore')}
            </p>
            <div
              className="flex flex-wrap gap-1"
              role="radiogroup"
              aria-label={t('yourScore')}
            >
              {Array.from({ length: 10 }, (_, k) => k + 1).map((n) => (
                <Button
                  key={n}
                  size="xs"
                  variant={score === n ? 'default' : 'outline'}
                  role="radio"
                  aria-checked={score === n}
                  onClick={() => setScore(n)}
                >
                  {n}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="agent-review-notes"
              className="text-muted-foreground text-xs font-medium"
            >
              {t('notes')}
            </label>
            <Textarea
              id="agent-review-notes"
              value={notes}
              maxLength={REVIEW_NOTES_MAX}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t('notesPlaceholder')}
              rows={4}
            />
          </div>

          {error && <p className="text-destructive text-sm">{error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={score == null || saving}
              onClick={() => void save()}
            >
              {saving && <Loader2 className="size-4 animate-spin" />}
              {t('save')}
            </Button>
            <p className="text-muted-foreground text-xs">{t('final')}</p>
          </div>
        </>
      )}
    </section>
  );
}
