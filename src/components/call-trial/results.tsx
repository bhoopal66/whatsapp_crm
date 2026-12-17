'use client';

// What the trial showed: the figures at the top, the cost against a month
// of every recorded call, the two people side by side, how good the text
// is, and each call. Figures only; a call's words open in CallSheet.

import {
  CircleCheck,
  CircleDot,
  CircleX,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import type { ComponentType, ReactNode } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  aedText,
  countText,
  languageName,
  minutesText,
  scoreText,
  usdText,
} from '@/lib/call-trial/format';
import {
  ANALYSIS_USD_PER_MILLION_IN,
  ANALYSIS_USD_PER_MILLION_OUT,
  PRICES_READ_ON,
  SPEECH_USD_PER_MINUTE,
} from '@/lib/call-trial/prices';
import {
  byPerson,
  failuresOf,
  languagesHeard,
  monthlyProjection,
  trialTotals,
  verdictCounts,
  worthRetrying,
} from '@/lib/call-trial/report';
import type { TrialOverview, TrialRow, Verdict } from '@/lib/call-trial/types';
import { playerClock } from '@/lib/pbx/timeline';
import { cn } from '@/lib/utils';

const th = 'px-3 py-2 font-medium whitespace-nowrap';
const td = 'px-3 py-2';
const num = 'px-3 py-2 text-end tabular-nums whitespace-nowrap';

export const VERDICT_LOOK: Record<
  Verdict,
  { icon: ComponentType<{ className?: string }>; tone: string }
> = {
  good: { icon: CircleCheck, tone: 'text-success' },
  partly: { icon: CircleDot, tone: 'text-warning' },
  poor: { icon: CircleX, tone: 'text-destructive' },
};

/** A figure reads left to right in Arabic too. */
const Figure = ({ children }: { children: ReactNode }) => (
  <span dir="ltr">{children}</span>
);

function Tile({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: ReactNode;
}) {
  return (
    <div className="border-border bg-card rounded-xl border px-4 py-3">
      <div className="text-muted-foreground text-xs font-medium">{label}</div>
      <div className="mt-1 text-2xl font-semibold">
        <Figure>{value}</Figure>
      </div>
      {hint && (
        <div className="text-muted-foreground mt-0.5 text-xs">{hint}</div>
      )}
    </div>
  );
}

function Section({
  title,
  hint,
  action,
  children,
}: {
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-foreground text-sm font-semibold">{title}</h2>
          {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
        </div>
        {action}
      </div>
      <div className="border-border bg-card overflow-x-auto rounded-xl border">
        {children}
      </div>
    </section>
  );
}

/** One bar of a list whose bars share one scale; the figure stands beside. */
function Bar({ share, label }: { share: number; label: string }) {
  return (
    <div
      className="bg-primary/15 h-2 w-full min-w-16 overflow-hidden rounded-full"
      role="img"
      aria-label={label}
      title={label}
    >
      <div
        className="bg-primary h-full rounded-full"
        style={{ width: `${Math.min(100, Math.max(0, share * 100))}%` }}
      />
    </div>
  );
}

export function TrialResults({
  data,
  retrying,
  onRetry,
  onOpen,
}: {
  data: TrialOverview;
  /** A run is going, or a retry is being put in line. */
  retrying: boolean;
  onRetry: () => void;
  onOpen: (callId: string) => void;
}) {
  return (
    <div className="space-y-6">
      <Tiles data={data} />
      <Costs data={data} />
      <People data={data} />
      <Quality data={data} retrying={retrying} onRetry={onRetry} />
      <Calls data={data} onOpen={onOpen} />
    </div>
  );
}

function Tiles({ data }: { data: TrialOverview }) {
  const t = useTranslations('CallTrial.tiles');
  const totals = trialTotals(data.rows);
  const scored = data.rows.filter((r) => r.score !== null).length;
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <Tile
        label={t('analysed')}
        value={`${countText(totals.done)} / ${countText(totals.calls)}`}
        hint={t('analysedHint', { count: totals.failed })}
      />
      <Tile
        label={t('cost')}
        value={usdText(totals.totalUsd)}
        hint={<Figure>{aedText(totals.totalUsd)}</Figure>}
      />
      <Tile
        label={t('perCall')}
        value={totals.usdPerCall === null ? '—' : usdText(totals.usdPerCall)}
        hint={
          totals.usdPerMinute === null
            ? undefined
            : t.rich('perMinute', {
                cost: usdText(totals.usdPerMinute),
                f: (text) => <Figure>{text}</Figure>,
              })
        }
      />
      <Tile
        label={t('minutes')}
        value={minutesText(totals.audioMinutes)}
        hint={t('minutesHint')}
      />
      <Tile
        label={t('time')}
        value={
          totals.secondsPerCall === null
            ? '—'
            : countText(Math.round(totals.secondsPerCall))
        }
        hint={t('timeHint')}
      />
      <Tile
        label={t('score')}
        value={totals.score === null ? '—' : scoreText(totals.score)}
        hint={t('scoreHint', { count: scored })}
      />
    </div>
  );
}

function Costs({ data }: { data: TrialOverview }) {
  const t = useTranslations('CallTrial.costs');
  const format = useFormatter();
  const totals = trialTotals(data.rows);
  const month = monthlyProjection(data.volume, data.rows);
  const lines = [
    {
      key: 'trial',
      label: t('trial'),
      hint: t('trialHint'),
      calls: totals.calls - totals.open,
      minutes: totals.audioMinutes,
      speech: totals.speechUsd,
      analysis: totals.analysisUsd,
      total: totals.totalUsd,
    },
    {
      key: 'month',
      label: t('month', { days: data.volume.days }),
      hint: t(month.measured ? 'monthMeasured' : 'monthGuess'),
      calls: month.calls,
      minutes: month.minutes,
      speech: month.speechUsd,
      analysis: month.analysisUsd,
      total: month.totalUsd,
    },
  ];
  return (
    <Section
      title={t('title')}
      hint={t.rich('prices', {
        date: format.dateTime(new Date(PRICES_READ_ON), {
          dateStyle: 'medium',
        }),
        minute: `$${SPEECH_USD_PER_MINUTE}`,
        input: `$${ANALYSIS_USD_PER_MILLION_IN.toFixed(2)}`,
        output: `$${ANALYSIS_USD_PER_MILLION_OUT.toFixed(2)}`,
        f: (text) => <Figure>{text}</Figure>,
      })}
    >
      <table className="w-full min-w-[720px] text-sm">
        <thead>
          <tr className="border-border text-muted-foreground border-b text-xs">
            <th scope="col" className={cn(th, 'text-start')}>
              <span className="sr-only">{t('what')}</span>
            </th>
            {(
              [
                'calls',
                'minutes',
                'speech',
                'analysis',
                'total',
                'dirhams',
              ] as const
            ).map((k) => (
              <th key={k} scope="col" className={cn(th, 'text-end')}>
                {t(k)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr
              key={l.key}
              className="border-border border-b align-top last:border-b-0"
            >
              <th scope="row" className={cn(td, 'text-start font-medium')}>
                {l.label}
                <div className="text-muted-foreground text-xs font-normal">
                  {l.hint}
                </div>
              </th>
              <td className={num}>
                <Figure>{countText(l.calls)}</Figure>
              </td>
              <td className={num}>
                <Figure>{minutesText(l.minutes)}</Figure>
              </td>
              <td className={num}>
                <Figure>{usdText(l.speech)}</Figure>
              </td>
              <td className={num}>
                <Figure>{usdText(l.analysis)}</Figure>
              </td>
              <td className={cn(num, 'font-semibold')}>
                <Figure>{usdText(l.total)}</Figure>
              </td>
              <td className={num}>
                <Figure>{aedText(l.total)}</Figure>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

function People({ data }: { data: TrialOverview }) {
  const t = useTranslations('CallTrial.people');
  const people = byPerson(data.rows, data.people);
  return (
    <Section title={t('title')} hint={t('hint')}>
      <table className="w-full min-w-[640px] text-sm">
        <thead>
          <tr className="border-border text-muted-foreground border-b text-xs">
            <th scope="col" className={cn(th, 'text-start')}>
              {t('person')}
            </th>
            <th scope="col" className={cn(th, 'text-end')}>
              {t('calls')}
            </th>
            <th scope="col" className={cn(th, 'text-end')}>
              {t('minutes')}
            </th>
            <th scope="col" className={cn(th, 'w-2/5 text-start')}>
              {t('score')}
            </th>
            <th scope="col" className={cn(th, 'text-end')}>
              {t('cost')}
            </th>
          </tr>
        </thead>
        <tbody>
          {people.map((p) => (
            <tr key={p.id} className="border-border border-b last:border-b-0">
              <th scope="row" className={cn(td, 'text-start font-medium')}>
                <bdi>{p.name || t('unnamed')}</bdi>
              </th>
              <td className={num}>
                <Figure>
                  {countText(p.done)} / {countText(p.calls)}
                </Figure>
              </td>
              <td className={num}>
                <Figure>{minutesText(p.audioMinutes)}</Figure>
              </td>
              <td className={td}>
                {p.score === null ? (
                  '—'
                ) : (
                  <div className="flex items-center gap-3">
                    <Bar
                      share={p.score / 10}
                      label={t('scoreOf', { score: scoreText(p.score) })}
                    />
                    <span className="shrink-0 tabular-nums" dir="ltr">
                      {scoreText(p.score)}
                    </span>
                  </div>
                )}
              </td>
              <td className={num}>
                <Figure>{usdText(p.totalUsd)}</Figure>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

function Quality({
  data,
  retrying,
  onRetry,
}: {
  data: TrialOverview;
  retrying: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations('CallTrial');
  const locale = useLocale();
  const verdicts = verdictCounts(data.rows);
  const languages = languagesHeard(data.rows);
  const most = Math.max(1, ...languages.map((l) => l.calls));
  const failures = failuresOf(data.rows);
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Section title={t('quality.title')} hint={t('quality.hint')}>
        <ul className="divide-border divide-y text-sm">
          {(['good', 'partly', 'poor'] as const).map((v) => {
            const { icon: Icon, tone } = VERDICT_LOOK[v];
            return (
              <li key={v} className="flex items-center gap-2 px-3 py-2">
                <Icon className={cn('size-4 shrink-0', tone)} aria-hidden />
                <span className="min-w-0 flex-1">{t(`verdict.${v}`)}</span>
                <span className="tabular-nums">{countText(verdicts[v])}</span>
              </li>
            );
          })}
        </ul>
      </Section>
      <Section title={t('languages.title')} hint={t('languages.hint')}>
        {languages.length === 0 ? (
          <p className="text-muted-foreground px-3 py-2 text-sm">
            {t('languages.none')}
          </p>
        ) : (
          <ul className="space-y-2 px-3 py-3 text-sm">
            {languages.map((l) => {
              const name = l.code
                ? languageName(l.code, locale)
                : t('languages.unknown');
              return (
                <li
                  key={l.code ?? ''}
                  className="grid grid-cols-[6rem_1fr_2rem] items-center gap-2"
                >
                  <span className="truncate">{name}</span>
                  <Bar
                    share={l.calls / most}
                    label={t('languages.calls', { name, count: l.calls })}
                  />
                  <span className="text-end tabular-nums">
                    {countText(l.calls)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
      <Section
        title={t('failures.title')}
        hint={t('failures.hint')}
        action={
          worthRetrying(failures) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={retrying || !data.key.saved}
              onClick={onRetry}
            >
              <RotateCcw className="size-4" aria-hidden />
              {t('failures.retry')}
            </Button>
          )
        }
      >
        {failures.length === 0 ? (
          <p className="text-muted-foreground px-3 py-2 text-sm">
            {t('failures.none')}
          </p>
        ) : (
          <ul className="divide-border divide-y text-sm">
            {failures.map((f) => (
              <li key={f.error} className="flex items-center gap-2 px-3 py-2">
                <span className="min-w-0 flex-1">{t(`errors.${f.error}`)}</span>
                <span className="tabular-nums">{countText(f.calls)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

function StatusCell({ row }: { row: TrialRow }) {
  const t = useTranslations('CallTrial');
  if (row.status === 'failed')
    return <Badge variant="destructive">{t('status.failed')}</Badge>;
  if (row.status !== 'done')
    return (
      <Badge variant="secondary">
        {(row.status === 'transcribing' || row.status === 'analysing') && (
          <Loader2 className="animate-spin" aria-hidden />
        )}
        {t(`status.${row.status}`)}
      </Badge>
    );
  if (!row.verdict)
    return (
      <span className="text-muted-foreground text-xs">
        {t('status.notJudged')}
      </span>
    );
  const { icon: Icon, tone } = VERDICT_LOOK[row.verdict];
  return (
    <span className="inline-flex items-center gap-1.5">
      <Icon className={cn('size-4', tone)} aria-hidden />
      {t(`verdict.${row.verdict}`)}
    </span>
  );
}

function Calls({
  data,
  onOpen,
}: {
  data: TrialOverview;
  onOpen: (callId: string) => void;
}) {
  const t = useTranslations('CallTrial.calls');
  const locale = useLocale();
  const format = useFormatter();
  const names = new Map(data.people.map((p) => [p.id, p.name]));
  return (
    <Section title={t('title')} hint={t('hint')}>
      <table className="w-full min-w-[860px] text-sm">
        <thead>
          <tr className="border-border text-muted-foreground border-b text-xs">
            <th scope="col" className={cn(th, 'text-start')}>
              {t('when')}
            </th>
            <th scope="col" className={cn(th, 'text-start')}>
              {t('person')}
            </th>
            <th scope="col" className={cn(th, 'text-start')}>
              {t('customer')}
            </th>
            <th scope="col" className={cn(th, 'text-end')}>
              {t('length')}
            </th>
            <th scope="col" className={cn(th, 'text-start')}>
              {t('language')}
            </th>
            <th scope="col" className={cn(th, 'text-end')}>
              {t('score')}
            </th>
            <th scope="col" className={cn(th, 'text-end')}>
              {t('cost')}
            </th>
            <th scope="col" className={cn(th, 'text-start')}>
              {t('text')}
            </th>
            <th scope="col" className={th}>
              <span className="sr-only">{t('open')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r) => {
            const when = r.startedAt
              ? format.dateTime(new Date(r.startedAt), {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })
              : '—';
            return (
              <tr
                key={r.callId}
                className="border-border border-b last:border-b-0"
              >
                <td className={cn(td, 'whitespace-nowrap')}>{when}</td>
                <td className={td}>
                  <bdi>{names.get(r.userId) || t('unnamed')}</bdi>
                </td>
                <td className={td}>
                  <bdi>{r.customer ?? t('noCustomer')}</bdi>
                </td>
                <td className={num}>
                  <Figure>
                    {playerClock(r.audioSeconds ?? r.talkSeconds)}
                  </Figure>
                </td>
                <td className={td}>
                  {r.language ? languageName(r.language, locale) : '—'}
                </td>
                <td className={num}>
                  {r.score === null ? '—' : <Figure>{r.score}</Figure>}
                </td>
                <td className={num}>
                  <Figure>{usdText(r.speechUsd + r.analysisUsd)}</Figure>
                </td>
                <td className={td}>
                  <StatusCell row={r} />
                </td>
                <td className={cn(td, 'text-end')}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t('openCall', { when })}
                    onClick={() => onOpen(r.callId)}
                  >
                    {t('open')}
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Section>
  );
}
