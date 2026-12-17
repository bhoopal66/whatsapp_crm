'use client';

// How far the run is, what stopped it, and its Pause, Continue and Clear.

import { Loader2, Pause, Play, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import type { TrialTotals } from '@/lib/call-trial/report';
import type { RunEnd } from '@/lib/call-trial/runner';

export type RunState = 'idle' | 'running' | 'pausing';

/** Ends that are news, not trouble. */
const CALM: readonly RunEnd[] = ['finished', 'paused'];

export function RunCard({
  totals,
  run,
  end,
  keySaved,
  onContinue,
  onPause,
  onClear,
}: {
  totals: TrialTotals;
  run: RunState;
  /** How the last run on this page ended; null: none, or one is going. */
  end: RunEnd | null;
  keySaved: boolean;
  onContinue: () => void;
  onPause: () => void;
  onClear: () => void;
}) {
  const t = useTranslations('CallTrial.run');
  if (totals.open === 0 && run === 'idle' && (end === null || end === 'paused'))
    return null;
  const through = totals.calls - totals.open;
  const percent = totals.calls ? (through / totals.calls) * 100 : 0;
  const text = t('progress', { done: through, total: totals.calls });
  return (
    <section className="border-border bg-card space-y-3 rounded-xl border px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex items-center gap-2 text-sm font-medium">
          {run !== 'idle' && (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          )}
          {text}
        </p>
        <div className="flex flex-wrap gap-2">
          {run !== 'idle' ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={run === 'pausing'}
              onClick={onPause}
            >
              <Pause className="size-4" aria-hidden />
              {t(run === 'pausing' ? 'pausing' : 'pause')}
            </Button>
          ) : (
            totals.open > 0 && (
              <>
                <Button
                  type="button"
                  size="sm"
                  disabled={!keySaved}
                  onClick={onContinue}
                >
                  <Play className="size-4" aria-hidden />
                  {t('continue')}
                </Button>
                {/* One already written down waits only for its analysis. */}
                {totals.queued > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={onClear}
                  >
                    <X className="size-4" aria-hidden />
                    {t('clear')}
                  </Button>
                )}
              </>
            )
          )}
        </div>
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={totals.calls}
        aria-valuenow={through}
        aria-label={text}
        className="bg-primary/15 h-2 overflow-hidden rounded-full"
      >
        <div
          className="bg-primary h-full rounded-full transition-[width]"
          style={{ width: `${percent}%` }}
        />
      </div>
      <p
        className={
          end && !CALM.includes(end)
            ? 'text-destructive text-sm'
            : 'text-muted-foreground text-sm'
        }
        aria-live="polite"
      >
        {run !== 'idle'
          ? t('keepOpen')
          : end
            ? t(`ends.${end}`)
            : t('waiting', { count: totals.open })}
      </p>
    </section>
  );
}
