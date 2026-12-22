'use client';

import {
  CircleAlert,
  CircleCheck,
  Loader2,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { channelDisplayName } from '@/lib/whatsapp/channel-management';
import {
  limitHolds,
  standsStill,
  type NumberProblem,
  type NumbersSummary,
  type TodayTotals,
} from '@/lib/whatsapp/number-overview';
import type { TeamActivityReport } from '@/lib/team-activity/report';

import { isPlainClick } from '../settings-nav';
import {
  Figure,
  Panel,
  TONE_SOFT,
  numberHref,
  useWhen,
  type Tone,
} from './parts';

/** The list's first heading: where the focus goes with no line to go to. */
export const LIST_TITLE = 'wa-hub-summary';

/**
 * The first thing on the page: do the numbers work, what is wrong and the
 * one button that puts it right, then today in four figures.
 */
export function HubOverview({
  summary,
  problems,
  totals,
  totalsLoading,
  report,
  checking,
  checkedAt,
  onCheck,
  onFix,
  onOpen,
}: {
  summary: NumbersSummary;
  problems: NumberProblem[];
  totals: TodayTotals | null;
  totalsLoading: boolean;
  report: TeamActivityReport | null;
  checking: boolean;
  checkedAt: Date | null;
  onCheck: () => void;
  onFix: (problem: NumberProblem) => void;
  onOpen: (id: string) => void;
}) {
  const t = useTranslations('Settings.waHub');
  const when = useWhen();

  const { total, stopped, starting, open } = summary;
  const [tone, Icon, title]: [Tone, typeof CircleCheck, string] =
    stopped > 0
      ? ['bad', CircleAlert, t('summary.stopped', { stopped, total })]
      : open > 0
        ? checking
          ? ['quiet', Loader2, t('summary.checking')]
          : ['quiet', CircleAlert, t('summary.open', { open })]
        : starting > 0
          ? ['warn', RefreshCw, t('summary.starting', { starting })]
          : ['good', CircleCheck, t('summary.working', { total })];

  return (
    <Panel labelledBy={LIST_TITLE}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-4">
        <span
          className={cn(
            'flex size-10 shrink-0 items-center justify-center rounded-full',
            TONE_SOFT[tone]
          )}
        >
          <Icon
            aria-hidden
            className={cn('size-5', Icon === Loader2 && 'animate-spin')}
          />
        </span>
        <div className="min-w-0 flex-1 basis-56" aria-live="polite">
          <h3
            id={LIST_TITLE}
            tabIndex={-1}
            className="text-foreground text-base font-semibold outline-none"
          >
            {title}
          </h3>
          <p className="text-muted-foreground text-sm">
            {checkedAt
              ? t('checkedAt', { time: when.time(checkedAt) })
              : t('checkedAuto')}
          </p>
        </div>
        <Button variant="outline" onClick={onCheck} disabled={checking}>
          <RefreshCw
            aria-hidden
            className={cn('size-4', checking && 'animate-spin')}
          />
          {checking ? t('checkingNow') : t('checkNow')}
        </Button>
      </div>

      {problems.length > 0 ? (
        <ul className="divide-border border-border divide-y border-t">
          {problems.map((problem) => (
            <ProblemRow
              key={problem.number.id}
              problem={problem}
              holds={limitHolds(report)}
              onFix={() => onFix(problem)}
              onOpen={() => onOpen(problem.number.id)}
            />
          ))}
        </ul>
      ) : null}
      {problems.some(standsStill) ? (
        <p className="text-muted-foreground bg-card-2 border-border border-t px-4 py-2.5 text-xs">
          {t('problem.chatsWait')}
        </p>
      ) : null}

      {totals || totalsLoading ? (
        <div className="border-border border-t px-4 py-3.5">
          <h4
            id="wa-hub-today"
            className="text-foreground text-xs font-semibold"
          >
            {t('today.all')}
          </h4>
          <dl
            aria-labelledby="wa-hub-today"
            className="mt-2 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4"
          >
            <Figure
              label={t('today.received')}
              value={totals?.received}
              loading={!totals}
            />
            <Figure
              label={t('today.sent')}
              value={totals?.sent}
              loading={!totals}
            />
            <Figure
              label={t('today.newChats')}
              value={totals?.newChats}
              loading={!totals}
            />
            <Figure
              label={t('today.failed')}
              value={totals?.failed}
              loading={!totals}
              warn={(totals?.failed ?? 0) > 0}
            />
          </dl>
        </div>
      ) : null}
    </Panel>
  );
}

/** One problem: what it is, what it means, and the button that fixes it. */
export function ProblemRow({
  problem,
  holds,
  onFix,
  onOpen,
}: {
  problem: NumberProblem;
  holds: boolean;
  onFix: () => void;
  /** Left out on the number's own page. */
  onOpen?: () => void;
}) {
  const t = useTranslations('Settings.waHub');
  const text = useProblemText(problem, holds, onOpen !== undefined);
  const { stopped, fix, number } = problem;
  const Icon = stopped ? CircleAlert : TriangleAlert;
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-2.5 px-4 py-3.5">
      <Icon
        aria-hidden
        className={cn(
          'mt-0.5 size-4 shrink-0',
          stopped ? 'text-destructive' : 'text-warning'
        )}
      />
      <div className="min-w-0 flex-1 basis-64">
        <p className="text-foreground text-sm font-medium">{text.title}</p>
        <p className="text-muted-foreground mt-0.5 max-w-[75ch] text-sm">
          {text.body}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {fix ? (
          <Button size="sm" onClick={onFix}>
            {t(`fix.${fix}`)}
          </Button>
        ) : null}
        {onOpen ? (
          <Button
            size="sm"
            variant="outline"
            render={<a href={numberHref(number.id)} />}
            nativeButton={false}
            onClick={(e) => {
              if (!isPlainClick(e)) return;
              e.preventDefault();
              onOpen();
            }}
          >
            {t('details')}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/**
 * What a problem says: the headline, and what it means for the work. In
 * brief on the list, which says once for all what waits meanwhile.
 */
export function useProblemText(
  problem: NumberProblem,
  holds: boolean,
  brief: boolean
) {
  const t = useTranslations('Settings.waHub.problem');
  const when = useWhen();
  const { kind, number, since, standIn, shares, today, address } = problem;
  const name = channelDisplayName(number);
  const count = today?.newChats ?? 0;
  const limit = today?.limit ?? 0;

  const meaning = (): string => {
    switch (kind) {
      case 'not_linked':
      case 'stuck':
      case 'banned':
        return since
          ? t(`${kind}.${brief ? 'brief' : 'since'}`, {
              when: when.long(since),
            })
          : t(`${kind}.body`);
      case 'token_lost':
        return t(
          number.provider === 'meta' ? 'token_lost.meta' : 'token_lost.body'
        );
      case 'not_receiving':
        return t('not_receiving.body');
      case 'never_linked':
        return t('never_linked.body');
      case 'unpaid':
        return t('unpaid.body');
      case 'limit_reached':
        return t(holds ? 'limit_reached.holds' : 'limit_reached.body');
      case 'limit_near':
        return t(holds ? 'limit_near.holds' : 'limit_near.body', { limit });
      case 'other_app':
        return t('other_app.body', { address: address ?? '' });
      case 'quality_low':
        return t('quality_low.body');
      default: {
        const unknown: never = kind;
        return unknown;
      }
    }
  };

  const meanwhile = !standsStill(problem)
    ? ''
    : !standIn
      ? t('noStandIn')
      : shares
        ? t(brief ? 'sharedBrief' : 'shared')
        : t(brief ? 'standInBrief' : 'standIn', {
            name: channelDisplayName(standIn),
          });

  return {
    title: t(`${kind}.title`, { name, count, limit }),
    body: [meaning(), meanwhile].filter(Boolean).join(' '),
  };
}
