'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import {
  Gauge,
  Loader2,
  Minus,
  RefreshCw,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useCan } from '@/hooks/use-can';
import type { ConversionBand } from '@/lib/conversion/constants';
import {
  conversionBlock,
  parseConversionView,
  type ConversionFactor,
  type ConversionScore,
  type ConversionView,
} from '@/lib/conversion/view';
import { sparklinePath } from '@/lib/insights/sparkline';
import { cn } from '@/lib/utils';

/**
 * A chat's conversion chance (migration 387, docs/conversion-chance.md),
 * beside Jev's customer insights: the last check (big percent, band with
 * an icon and a word, model vs Taamul-adjusted, the adjustments that
 * applied, the turn-by-turn line, who checked and when), earlier checks,
 * and "Check conversion chance" for agents and up. Nothing runs until a
 * person asks. While the workspace has it off and the chat was never
 * checked, it renders nothing (off means today's screen exactly).
 * `frame` wraps it in the host's section (the CustomerInsightsCard
 * pattern).
 */

type Tone = 'default' | 'wa';

const TONES: Record<Tone, { inner: string; text: string; sub: string }> = {
  default: {
    inner: 'bg-card-2',
    text: 'text-foreground',
    sub: 'text-muted-foreground',
  },
  wa: {
    inner: 'bg-wa-search',
    text: 'text-wa-text',
    sub: 'text-wa-text-secondary',
  },
};

const BAND_STYLE: Record<
  ConversionBand,
  { chip: string; stroke: string; Icon: typeof TrendingUp }
> = {
  high: {
    chip: 'bg-success-soft text-success',
    stroke: 'text-success',
    Icon: TrendingUp,
  },
  medium: {
    chip: 'bg-warning-soft text-warning',
    stroke: 'text-warning',
    Icon: Minus,
  },
  low: {
    chip: 'bg-destructive-soft text-destructive',
    stroke: 'text-destructive',
    Icon: TrendingDown,
  },
};

const SPARK_W = 120;
const SPARK_H = 28;

/** "+10" / "−15" (a real minus sign). */
function signed(n: number): string {
  return n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0';
}

type Loaded = { id: string; view: ConversionView | null; failed: boolean };

/** GET the chat's conversion status and history; never rejects. */
function fetchConversion(id: string): Promise<Loaded> {
  return fetch(`/api/conversations/${encodeURIComponent(id)}/conversion`, {
    cache: 'no-store',
  })
    .then(async (res) => {
      const view = res.ok ? parseConversionView(await res.json()) : null;
      return { id, view, failed: !view };
    })
    .catch(() => ({ id, view: null, failed: true }));
}

function useConversion(conversationId: string | null) {
  const [state, setState] = useState<Loaded | null>(null);
  useEffect(() => {
    if (!conversationId) return;
    let live = true;
    void fetchConversion(conversationId).then((next) => {
      if (live) setState(next);
    });
    return () => {
      live = false;
    };
  }, [conversationId]);
  const load = useCallback(async () => {
    if (!conversationId) return;
    setState(await fetchConversion(conversationId));
  }, [conversationId]);
  // Another chat's answer is never shown while this one loads.
  const current = state && state.id === conversationId ? state : null;
  return { current, load, setState };
}

export function ConversionChanceCard({
  conversationId,
  tone = 'default',
  frame,
}: {
  conversationId: string | null;
  tone?: Tone;
  frame: (title: string, body: ReactNode) => ReactNode;
}) {
  const t = useTranslations('ConversionChance');
  const canCheck = useCan('check-conversion-chance');
  const { current, load, setState } = useConversion(conversationId);
  const [running, setRunning] = useState<string | null>(null);
  const c = TONES[tone];

  if (!conversationId || !current) return null;
  if (current.failed || !current.view)
    return (
      <>
        {frame(
          t('title'),
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <p className={c.sub}>{t('loadFailed')}</p>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              {t('retry')}
            </Button>
          </div>
        )}
      </>
    );

  const view = current.view;
  const block = conversionBlock(view.status, canCheck);
  // Personal chats never show it; off with nothing checked = not there.
  if (view.status.personal) return null;
  if (block === 'disabled' && view.history.length === 0) return null;

  const busy = running === conversationId;
  async function check() {
    const id = conversationId;
    if (!id) return;
    setRunning(id);
    try {
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(id)}/conversion`,
        { method: 'POST' }
      );
      const body = (await res.json().catch(() => null)) as {
        score?: ConversionScore | null;
        hidden?: boolean;
        code?: string;
      } | null;
      if (res.ok && body?.hidden) {
        // Stored, but its floor or cap comes from a case this person
        // cannot open (387): only people who can see the case see it.
        toast.info(t('hiddenResult'));
        void load();
      } else if (res.ok && body?.score) {
        const score = body.score;
        setState((s) =>
          s && s.id === id && s.view
            ? {
                ...s,
                view: {
                  ...s.view,
                  latest: score,
                  history: [score, ...s.view.history].slice(0, 10),
                },
              }
            : s
        );
        // The stored row is the truth (names, parsing).
        void load();
      } else {
        const code = res.status === 429 && !body?.code ? 'rate' : body?.code;
        const known = [
          'rate',
          'conversion_busy',
          'conversion_timeout',
          'conversion_unreachable',
          'openai_key_rejected',
          'no_messages',
          'transfer_basis_required',
          'ai_spend_cap',
        ];
        toast.error(
          t(`errors.${known.includes(code ?? '') ? code : 'generic'}`)
        );
        if (
          code === 'conversion_disabled' ||
          code === 'conversion_not_configured' ||
          code === 'no_openai_key'
        )
          void load();
      }
    } catch {
      toast.error(t('errors.generic'));
    } finally {
      setRunning((r) => (r === id ? null : r));
    }
  }

  const button = block === null && (
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      onClick={() => void check()}
      className="w-full sm:w-auto"
    >
      {busy ? (
        <Loader2 className="size-4 animate-spin" aria-hidden />
      ) : view.latest ? (
        <RefreshCw className="size-4" aria-hidden />
      ) : (
        <Gauge className="size-4" aria-hidden />
      )}
      {view.latest ? t('checkAgain') : t('check')}
    </Button>
  );

  const body = (
    <div className="space-y-2">
      {view.latest ? (
        <ScoreBlock score={view.latest} tone={tone} />
      ) : (
        <p className={cn('text-xs', c.sub)}>{t('never')}</p>
      )}
      {busy && (
        <p role="status" className={cn('text-xs', c.sub)}>
          {t('checking')}
        </p>
      )}
      {block ? (
        <p className={cn('text-xs', c.sub)}>{t(`blocked.${block}`)}</p>
      ) : (
        button
      )}
      <History scores={view.history.slice(1)} tone={tone} />
      <p className={cn('text-xs leading-snug', c.sub)}>{t('estimateNote')}</p>
    </div>
  );
  return <>{frame(t('title'), body)}</>;
}

function ScoreBlock({ score, tone }: { score: ConversionScore; tone: Tone }) {
  const t = useTranslations('ConversionChance');
  const format = useFormatter();
  // Passed to relativeTime (no ENVIRONMENT_FALLBACK) and ticks each minute.
  const now = useNow({ updateInterval: 60_000 });
  const c = TONES[tone];
  const style = BAND_STYLE[score.band];
  const bandWord = t(`bands.${score.band}`);
  const when = format.relativeTime(new Date(score.createdAt), now);
  return (
    <div className={cn('space-y-3 rounded-lg px-3 py-2.5', c.inner)}>
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn('text-2xl font-semibold tabular-nums', c.text)}
          aria-label={t('percentAria', {
            percent: score.taamulPercent,
            band: bandWord,
          })}
        >
          {`${score.taamulPercent}%`}
        </span>
        <span
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
            style.chip
          )}
        >
          <style.Icon className="size-3.5" aria-hidden />
          {bandWord}
        </span>
      </div>
      <p className={cn('text-xs', c.sub)}>
        {t('modelVsTaamul', {
          model: score.modelPercent,
          taamul: score.taamulPercent,
        })}
      </p>
      <Factors factors={score.factors} tone={tone} />
      <Trend score={score} tone={tone} />
      <p className={cn('text-xs', c.sub)}>
        {score.requestedBy?.name
          ? t('checkedBy', { when, name: score.requestedBy.name })
          : t('checkedAt', { when })}
      </p>
    </div>
  );
}

function factorLabel(
  t: ReturnType<typeof useTranslations>,
  f: ConversionFactor
): string {
  switch (f.code) {
    case 'documents':
      return t('factors.documents', { count: f.count ?? 1 });
    case 'quiet':
      return t('factors.quiet', { days: f.days ?? 0 });
    case 'unanswered':
      return t('factors.unanswered', { days: f.days ?? 0 });
    case 'bank_chosen':
      return t('factors.bank_chosen');
    default:
      return t(`factors.${f.code}`, { value: f.value });
  }
}

function Factors({
  factors,
  tone,
}: {
  factors: ConversionFactor[];
  tone: Tone;
}) {
  const t = useTranslations('ConversionChance');
  const c = TONES[tone];
  if (factors.length === 0)
    return <p className={cn('text-xs', c.sub)}>{t('noFactors')}</p>;
  return (
    <div className="space-y-1">
      <p className={cn('text-xs font-medium', c.sub)}>{t('why')}</p>
      <ul className="space-y-1">
        {factors.map((f) => (
          <li
            key={f.code}
            className={cn(
              'flex items-start justify-between gap-2 text-xs',
              c.text
            )}
          >
            <span className="min-w-0">{factorLabel(t, f)}</span>
            <span
              className={cn('shrink-0 tabular-nums', f.applied === 0 && c.sub)}
            >
              {f.applied === 0 ? t('noChange') : signed(f.applied)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Trend({ score, tone }: { score: ConversionScore; tone: Tone }) {
  const t = useTranslations('ConversionChance');
  const c = TONES[tone];
  const values = score.turns.map((x) => x.probability * 100);
  const d = sparklinePath(values, 100, SPARK_W, SPARK_H, 2);
  if (!d) return null;
  const first = Math.round(values[0]!);
  const last = Math.round(values[values.length - 1]!);
  return (
    <div className="space-y-1">
      <p className={cn('text-xs font-medium', c.sub)}>{t('trend.title')}</p>
      <div className="flex items-center gap-2">
        <svg
          role="img"
          aria-label={t('trend.aria', { count: values.length, first, last })}
          viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
          width={SPARK_W}
          height={SPARK_H}
          className={cn('shrink-0', BAND_STYLE[score.band].stroke)}
        >
          <path
            d={d}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className={cn('text-xs', c.sub)}>
          {t('trend.summary', { first, last })}
        </span>
      </div>
    </div>
  );
}

function History({ scores, tone }: { scores: ConversionScore[]; tone: Tone }) {
  const t = useTranslations('ConversionChance');
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const c = TONES[tone];
  if (scores.length === 0) return null;
  return (
    <details className="text-xs">
      <summary className={cn('cursor-pointer', c.sub)}>
        {t('history', { count: scores.length })}
      </summary>
      <ul className="mt-1 space-y-0.5">
        {scores.map((s) => (
          <li key={s.id} className={cn('tabular-nums', c.text)}>
            {t('historyItem', {
              percent: s.taamulPercent,
              band: t(`bands.${s.band}`),
              when: format.relativeTime(new Date(s.createdAt), now),
            })}
          </li>
        ))}
      </ul>
    </details>
  );
}
