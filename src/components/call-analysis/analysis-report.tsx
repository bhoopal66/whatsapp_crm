'use client';

// A conversation's sales analysis (lib/call-analysis/report.ts): the
// customer insights, then, only when it was sent, the coaching about our
// team member. Shared by the call transcript's panel (migration 402) and
// Agent reviews (403). Whoever renders it decides nothing: a viewer who
// may not see the coaching never receives it.

import {
  CircleAlert,
  Gauge,
  Megaphone,
  MessageSquareQuote,
  Swords,
  ThumbsUp,
  TrendingUp,
  Wrench,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';

import type {
  CallCoaching,
  CallInsights,
  EngagementLevel,
  NextStep,
  Sentiment,
} from '@/lib/call-analysis/report';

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
        // Not dir="auto" on the <li>: its bullet would change sides.
        <li key={s}>
          <bdi>{s}</bdi>
        </li>
      ))}
    </ul>
  );
}

export function AnalysisReport({
  insights: i,
  coaching,
  coachingNote = true,
  stepAction,
}: {
  insights: CallInsights;
  coaching: CallCoaching | null;
  /** The "seen only by leaders" line under the coaching. */
  coachingNote?: boolean;
  /** Something to do with a next step, shown after it (the call panel's "Create task"). */
  stepAction?: (step: NextStep, index: number) => ReactNode;
}) {
  const t = useTranslations('CustomerTimeline.callAnalysis');
  return (
    <>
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
            {i.nextSteps.map((s, n) => (
              <li key={`${n}:${s.owner}`} dir="auto">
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
                {stepAction?.(s, n)}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {coaching && (
        <div className="bg-card space-y-2 rounded-md border p-2">
          <p className="flex items-center gap-1 text-xs font-medium">
            <Gauge className="size-3.5" aria-hidden />
            {t('coachingTitle')}
            <span className="ms-auto text-sm font-semibold">
              {t('score', { score: coaching.score })}
            </span>
          </p>
          {coaching.strengths.length > 0 && (
            <Section
              icon={<ThumbsUp className="size-3.5" aria-hidden />}
              title={t('strengths')}
            >
              <Items items={coaching.strengths} />
            </Section>
          )}
          {coaching.improvements.length > 0 && (
            <Section
              icon={<Wrench className="size-3.5" aria-hidden />}
              title={t('improvements')}
            >
              <Items items={coaching.improvements} />
            </Section>
          )}
          {coachingNote && (
            <p className="text-muted-foreground text-xs">{t('coachingNote')}</p>
          )}
        </div>
      )}
    </>
  );
}
