'use client';

// Automatic AI reviews of new agents' calls (migration 413,
// docs/agent-reviews.md): the switch, whether it runs and what stops it,
// and each new agent's scores. It loads by itself, so nothing that goes
// wrong here hides the leaders' reviews under it. The decisions are in
// lib/agent-reviews/auto-view.ts; AutoReviewsCard draws what it is given.

import { Loader2, Sparkles, TriangleAlert } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';

import { AgentList } from '@/components/agent-reviews/auto-review-agents';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { AUTO_REVIEWS_PER_DAY } from '@/lib/agent-reviews/auto-types';
import {
  afterSwitch,
  type AutoReviewAnswer,
  type AutoReviewStatus,
  autoReviewStatus,
  dubaiDateTime,
  queueTotals,
  reloadDue,
} from '@/lib/agent-reviews/auto-view';

export type AutoLoad =
  | { state: 'loading' }
  | { state: 'failed' }
  // readAt: "day 5 of 30" and "nothing has run since" count from then.
  | { state: 'ready'; answer: AutoReviewAnswer; readAt: number };

/** What the last press could not do, said next to its control. */
export type AutoProblem = 'saveFailed' | 'retryFailed' | 'retryTooOld';

/** How often the clock is looked at; reloadDue says when to read. */
const TICK_MS = 5_000;

export function AutoReviewsPanel() {
  const [load, setLoad] = useState<AutoLoad>({ state: 'loading' });
  const [saving, setSaving] = useState<boolean | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [problem, setProblem] = useState<AutoProblem | null>(null);
  const [openAgent, setOpenAgent] = useState<string | null>(null);
  // Only the newest read counts: one sent before the switch was saved
  // would put it back.
  const newest = useRef(0);
  const askedAt = useRef(0);

  const read = useCallback(async () => {
    const mine = ++newest.current;
    askedAt.current = Date.now();
    let next: AutoLoad = { state: 'failed' };
    try {
      const res = await fetch('/api/agent-reviews/auto', { cache: 'no-store' });
      if (res.ok)
        next = {
          state: 'ready',
          answer: (await res.json()) as AutoReviewAnswer,
          readAt: Date.now(),
        };
    } catch {
      // stays 'failed'
    }
    if (mine !== newest.current) return;
    // One missed refresh does not take the scores off the screen.
    setLoad((was) =>
      next.state === 'failed' && was.state === 'ready' ? was : next
    );
  }, []);

  useEffect(() => {
    void read();
  }, [read]);

  const enabled =
    load.state === 'ready' && load.answer.overview?.enabled === true;
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      const visible = document.visibilityState === 'visible';
      const nowMs = Date.now();
      if (reloadDue({ enabled, visible, askedAt: askedAt.current, nowMs }))
        void read();
    };
    const timer = window.setInterval(tick, TICK_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [enabled, read]);

  const save = async (on: boolean) => {
    setSaving(on);
    setProblem(null);
    try {
      const res = await fetch('/api/agent-reviews/auto', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: on }),
      });
      if (!res.ok) throw new Error('not saved');
      setLoad((was) =>
        was.state === 'ready' && was.answer.overview
          ? {
              ...was,
              answer: {
                ...was.answer,
                overview: afterSwitch(was.answer.overview, on),
              },
            }
          : was
      );
      void read();
    } catch {
      setProblem('saveFailed');
    }
    setSaving(null);
  };

  const retry = async () => {
    setRetrying(true);
    setProblem(null);
    try {
      const res = await fetch('/api/agent-reviews/auto/retry', {
        method: 'POST',
      });
      if (!res.ok) throw new Error('not retried');
      const { retried } = (await res.json()) as { retried: number };
      // Only the last 14 days go back; the older ones stay counted.
      if (retried === 0) setProblem('retryTooOld');
      await read();
    } catch {
      setProblem('retryFailed');
    }
    setRetrying(false);
  };

  return (
    <AutoReviewsCard
      load={load}
      saving={saving}
      retrying={retrying}
      problem={problem}
      openAgent={openAgent}
      onReload={() => {
        setLoad({ state: 'loading' });
        void read();
      }}
      onSwitch={(on) => void save(on)}
      onRetry={() => void retry()}
      onToggleAgent={(id) => setOpenAgent((was) => (was === id ? null : id))}
    />
  );
}

export function AutoReviewsCard({
  load,
  saving,
  retrying,
  problem,
  openAgent,
  onReload,
  onSwitch,
  onRetry,
  onToggleAgent,
}: {
  load: AutoLoad;
  /** The position being saved; null when nothing is. */
  saving: boolean | null;
  retrying: boolean;
  problem: AutoProblem | null;
  openAgent: string | null;
  onReload: () => void;
  onSwitch: (on: boolean) => void;
  onRetry: () => void;
  onToggleAgent: (id: string) => void;
}) {
  const t = useTranslations('AgentReviews.auto');
  const id = useId();

  if (load.state === 'loading')
    return (
      <p className="text-muted-foreground flex items-center gap-1.5 text-sm">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        {t('loading')}
      </p>
    );
  if (load.state === 'failed')
    return (
      <div className="bg-card flex flex-wrap items-center gap-2 rounded-lg border p-4">
        <p className="text-destructive text-sm" role="alert">
          {t('loadFailed')}
        </p>
        <Button size="sm" variant="outline" onClick={onReload}>
          {t('tryAgain')}
        </Button>
      </div>
    );
  const { overview, blocked, provider } = load.answer;
  if (!overview) return null;

  const { waiting, failed } = queueTotals(overview.agents);
  return (
    <section
      className="bg-card space-y-3 rounded-lg border p-4"
      aria-labelledby={`${id}-title`}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2
          id={`${id}-title`}
          className="flex items-center gap-1.5 text-sm font-semibold"
        >
          <Sparkles className="size-4" aria-hidden />
          {t('title')}
        </h2>
        {overview.can_manage && (
          <div className="ms-auto flex items-center gap-2">
            <Label id={`${id}-label`} htmlFor={`${id}-switch`}>
              {t('switchLabel')}
            </Label>
            <Switch
              id={`${id}-switch`}
              aria-labelledby={`${id}-label`}
              checked={saving ?? overview.enabled}
              disabled={saving !== null}
              onCheckedChange={(on) => onSwitch(on)}
            />
          </div>
        )}
      </div>
      {problem === 'saveFailed' && (
        <p className="text-destructive text-sm" role="alert">
          {t('saveFailed')}
        </p>
      )}

      <div className="text-muted-foreground space-y-1 text-sm">
        <p>{t('what', { count: AUTO_REVIEWS_PER_DAY })}</p>
        {overview.can_manage && (
          <p>
            {t('privacy', { provider: t(`providers.${provider ?? 'none'}`) })}
          </p>
        )}
      </div>

      <div className="space-y-2">
        <div aria-live="polite" className="space-y-1 text-sm">
          <StatusText
            status={autoReviewStatus(overview, blocked, load.readAt)}
          />
          {waiting > 0 && <p>{t('waiting', { count: waiting })}</p>}
          {failed > 0 && <p>{t('failed', { count: failed })}</p>}
        </div>
        {failed > 0 && overview.can_manage && (
          <Button
            size="sm"
            variant="outline"
            disabled={retrying}
            onClick={onRetry}
          >
            {retrying && <Loader2 className="size-4 animate-spin" />}
            {t('retry')}
          </Button>
        )}
        {(problem === 'retryFailed' || problem === 'retryTooOld') && (
          <p className="text-destructive text-sm" role="alert">
            {t(problem)}
          </p>
        )}
      </div>

      <AgentList
        agents={overview.agents}
        readAt={load.readAt}
        openAgent={openAgent}
        onToggle={onToggleAgent}
      />
    </section>
  );
}

function StatusText({ status: s }: { status: AutoReviewStatus }) {
  const t = useTranslations('AgentReviews.auto');
  const locale = useLocale();
  switch (s.kind) {
    case 'off':
      return (
        <>
          <p>{t(s.canManage ? 'status.off' : 'status.offAsk')}</p>
          {s.blocked && (
            <p className="text-warning">
              {t('status.beforeOn', { reason: t(`pauses.${s.blocked}`) })}
            </p>
          )}
        </>
      );
    case 'paused':
      return (
        <Warning>
          <p className="font-medium">{t(`pauses.${s.reason}`)}</p>
          {s.since && (
            <p>
              {t('status.pausedSince', {
                when: dubaiDateTime(s.since, locale),
              })}
            </p>
          )}
          <p>{t('status.goesOn')}</p>
        </Warning>
      );
    case 'stalled':
      return (
        <Warning>
          <p>{t('status.stalled', { when: dubaiDateTime(s.since, locale) })}</p>
        </Warning>
      );
    case 'starting':
      return <p>{t('status.starting')}</p>;
    case 'running':
      return (
        <p>{t('status.running', { when: dubaiDateTime(s.at, locale) })}</p>
      );
  }
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <div className="border-warning/30 bg-warning-soft flex gap-2 rounded-md border p-3">
      <TriangleAlert className="text-warning size-4 shrink-0" aria-hidden />
      <div className="min-w-0 space-y-1">{children}</div>
    </div>
  );
}
