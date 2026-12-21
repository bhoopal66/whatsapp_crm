'use client';

// Under an open call transcript: the call's sales analysis (migration
// 402, lib/call-analysis). A saved report is loaded when the transcript
// opens; "Analyse call" asks the Assistant for one (or a fresh one) and
// saves it. The coaching block (a score out of 10 about our team
// member) only ever arrives for a team leader and up or a call reviewer:
// the route leaves it out for everyone else, so nothing here hides it.
// Each of our own next steps carries "Create task" for an agent and up.

import { BarChart3, Loader2, Sparkles } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { AnalysisReport } from '@/components/call-analysis/analysis-report';
import { NextStepTaskButton } from '@/components/call-analysis/next-step-task-button';
import { Button } from '@/components/ui/button';
import { useCan } from '@/hooks/use-can';
import { savedAnalysisFrom } from '@/lib/call-analysis/saved-answer';
import type { CallAnalysisView } from '@/lib/call-analysis/view';

export function CallAnalysisPanel({ callId }: { callId: string }) {
  const t = useTranslations('CustomerTimeline.callAnalysis');
  const tc = useTranslations('ChatAssist');
  const locale = useLocale();
  const canCreateTasks = useCan('create-tasks');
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
    // A new call must not show the previous call's report or error.
    setAnalysis(null);
    setError(null);
    setLoading(true);
    void (async () => {
      try {
        const { res, data } = await call(false);
        if (live) setAnalysis(savedAnalysisFrom(res.ok, data));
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
      {a && (
        <div className="bg-card-2 space-y-3 rounded-md p-2">
          <AnalysisReport
            insights={a.insights}
            coaching={a.coaching}
            stepAction={
              canCreateTasks
                ? (step, index) =>
                    step.owner === 'us' ? (
                      // Keyed by the report: "Analyse again" starts fresh.
                      <NextStepTaskButton
                        key={`${a.analysedAt}:${index}`}
                        callId={callId}
                        step={step}
                        index={index}
                      />
                    ) : null
                : undefined
            }
          />
          <p className="text-muted-foreground flex items-center gap-1 text-xs">
            <Sparkles className="size-3 shrink-0" aria-hidden />
            {t('footnote', { when: when(a.analysedAt) })}
          </p>
        </div>
      )}
    </div>
  );
}
