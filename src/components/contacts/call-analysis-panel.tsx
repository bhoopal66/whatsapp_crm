'use client';

// Under an open call transcript: the call's sales analysis (migration
// 400, lib/call-analysis). A saved report is loaded when the transcript
// opens; "Analyse call" asks the Assistant for one (or a fresh one) and
// saves it. The coaching block (a score out of 10 about our team
// member) only ever arrives for a team leader and up or a call reviewer:
// the route leaves it out for everyone else, so nothing here hides it.

import {
  BarChart3,
  CircleAlert,
  Gauge,
  Loader2,
  Megaphone,
  MessageSquareQuote,
  Sparkles,
  Swords,
  ThumbsUp,
  TrendingUp,
  Wrench,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type { CallAnalysisView } from '@/lib/call-analysis/view';
import type { EngagementLevel, Sentiment } from '@/lib/call-analysis/report';

const SENTIMENT_TONE: Record<Sentiment, string> = {
  positive: 'bg-success-soft text-success',
  neutral: 'bg-muted text-muted-foreground',
  negative: 'bg-destructive-soft text-destructive',
  mixed: 'bg-warning-soft text-warning',
};
const ENGAGEMENT_TONE: Record<EngagementLevel, string> = {
  high: 'bg-success-soft text-success',
  medium: 'bg-info-soft text-info',
  low: 'bg-warning-soft text-warning',
};

function Section({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <div>
      <p className="text-muted-foreground flex items-center gap-1 text-xs font-medium">
        {icon}
        {title}
      </p>
      <div className="mt-0.5 text-sm">{children}</div>
    </div>
  );
}

function Items({ items }: { items: string[] }) {
  return (
    <ul className="list-disc space-y-0.5 ps-4">
      {items.map((s) => (
        <li key={s} dir="auto">
          {s}
        </li>
      ))}
    </ul>
  );
}

export function CallAnalysisPanel({ callId }: { callId: string }) {
  const t = useTranslations('CustomerTimeline.callAnalysis');
  const tc = useTranslations('ChatAssist');
  const locale = useLocale();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [analysis, setAnalysis] = useState<CallAnalysisView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const call = async (run: boolean) => {
    const res = await fetch(
      `/api/pbx/calls/${encodeURIComponent(callId)}/analysis`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(run ? { run: true, locale } : {}),
      }
    );
    const data = (await res.json().catch(() => ({}))) as {
      status?: string;
      analysis?: CallAnalysisView;
      code?: string;
    };
    return { res, data };
  };

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const { res, data } = await call(false);
        if (live && res.ok && data.status === 'done' && data.analysis)
          setAnalysis(data.analysis);
      } catch {
        // No saved report shown; the button still works.
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callId]);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const { res, data } = await call(true);
      if (!res.ok || !data.analysis) {
        setError(
          data.code === 'chat_assist_off'
            ? tc('errors.off')
            : data.code === 'chat_assist_role'
              ? t('notForRole')
              : data.code === 'ai_not_configured'
                ? tc('errors.noAi')
                : res.status === 409
                  ? t('refused')
                  : res.status === 429
                    ? tc('errors.busy')
                    : tc('errors.failed')
        );
        return;
      }
      setAnalysis(data.analysis);
    } catch {
      setError(tc('errors.failed'));
    } finally {
      setBusy(false);
    }
  };

  const when = (iso: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));

  const a = analysis;
  const i = a?.insights;
  return (
    <div className="mt-2 space-y-2">
      <Button
        size="xs"
        variant="outline"
        disabled={busy || loading}
        onClick={() => void run()}
      >
        {busy || loading ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <BarChart3 className="size-3.5" />
        )}
        {a ? t('again') : t('analyse')}
      </Button>
      {error && <p className="text-destructive text-xs">{error}</p>}
      {a && i && (
        <div className="bg-card-2 space-y-3 rounded-md p-2">
          <div className="flex flex-wrap items-center gap-2">
            {i.sentiment.overall && (
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${SENTIMENT_TONE[i.sentiment.overall]}`}
              >
                {t('sentimentLabel', {
                  value: t(`sentiment.${i.sentiment.overall}`),
                })}
              </span>
            )}
            {i.engagement.level && (
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${ENGAGEMENT_TONE[i.engagement.level]}`}
              >
                {t('engagementLabel', {
                  value: t(`engagement.${i.engagement.level}`),
                })}
              </span>
            )}
          </div>
          {(i.sentiment.summary || i.engagement.summary) && (
            <p className="text-sm" dir="auto">
              {[i.sentiment.summary, i.engagement.summary]
                .filter(Boolean)
                .join(' ')}
            </p>
          )}
          {i.painPoints.length > 0 && (
            <Section
              icon={<CircleAlert className="size-3.5" aria-hidden />}
              title={t('painPoints')}
            >
              <Items items={i.painPoints} />
            </Section>
          )}
          {i.keyPhrases.length > 0 && (
            <Section
              icon={<MessageSquareQuote className="size-3.5" aria-hidden />}
              title={t('keyPhrases')}
            >
              <div className="flex flex-wrap gap-1">
                {i.keyPhrases.map((p) => (
                  <span
                    key={p}
                    dir="auto"
                    className="bg-card rounded-md border px-1.5 py-0.5 text-xs"
                  >
                    {p}
                  </span>
                ))}
              </div>
            </Section>
          )}
          {i.opportunities.length > 0 && (
            <Section
              icon={<TrendingUp className="size-3.5" aria-hidden />}
              title={t('opportunities')}
            >
              <Items items={i.opportunities} />
            </Section>
          )}
          {i.competitorMentions.length > 0 && (
            <Section
              icon={<Swords className="size-3.5" aria-hidden />}
              title={t('competitors')}
            >
              <Items items={i.competitorMentions} />
            </Section>
          )}
          {i.nextSteps.length > 0 && (
            <Section
              icon={<Megaphone className="size-3.5" aria-hidden />}
              title={t('nextSteps')}
            >
              <ul className="space-y-0.5">
                {i.nextSteps.map((s) => (
                  <li key={`${s.owner}:${s.action}`} dir="auto">
                    <span className="text-muted-foreground text-xs">
                      {t(`owner.${s.owner}`)}
                      {': '}
                    </span>
                    {s.action}
                    {s.when && (
                      <span className="text-muted-foreground text-xs">
                        {' '}
                        ({s.when})
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {a.coaching && (
            <div className="bg-card space-y-2 rounded-md border p-2">
              <p className="flex items-center gap-1 text-xs font-medium">
                <Gauge className="size-3.5" aria-hidden />
                {t('coachingTitle')}
                <span className="ms-auto text-sm font-semibold">
                  {t('score', { score: a.coaching.score })}
                </span>
              </p>
              {a.coaching.strengths.length > 0 && (
                <Section
                  icon={<ThumbsUp className="size-3.5" aria-hidden />}
                  title={t('strengths')}
                >
                  <Items items={a.coaching.strengths} />
                </Section>
              )}
              {a.coaching.improvements.length > 0 && (
                <Section
                  icon={<Wrench className="size-3.5" aria-hidden />}
                  title={t('improvements')}
                >
                  <Items items={a.coaching.improvements} />
                </Section>
              )}
              <p className="text-muted-foreground text-xs">
                {t('coachingNote')}
              </p>
            </div>
          )}
          <p className="text-muted-foreground flex items-center gap-1 text-xs">
            <Sparkles className="size-3 shrink-0" aria-hidden />
            {t('footnote', { when: when(a.analysedAt) })}
          </p>
        </div>
      )}
    </div>
  );
}
