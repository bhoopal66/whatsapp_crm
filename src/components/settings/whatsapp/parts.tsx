'use client';

// Small pieces the WhatsApp number screens share, so a state looks and
// reads the same in the list, on a number's page and in the sending rules.

import { useState, type ReactNode } from 'react';
import {
  Ban,
  Bot,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CircleX,
  GitBranch,
  Loader2,
  Megaphone,
  MessageSquarePlus,
  Plug,
  RefreshCw,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useFormatter, useNow, useTranslations } from 'next-intl';

import { cn } from '@/lib/utils';
import {
  limitLevel,
  type Job,
  type NumberState,
  type NumberToday,
} from '@/lib/whatsapp/number-overview';

export type Tone = 'good' | 'warn' | 'bad' | 'quiet';

export const TONE_SOFT: Record<Tone, string> = {
  good: 'bg-success-soft text-success',
  warn: 'bg-warning-soft text-warning',
  bad: 'bg-destructive-soft text-destructive',
  quiet: 'bg-muted text-muted-foreground',
};

export const TONE_TEXT: Record<Tone, string> = {
  good: 'text-success',
  warn: 'text-warning',
  bad: 'text-destructive',
  quiet: 'text-muted-foreground',
};

const STATE_LOOK: Record<NumberState, { tone: Tone; icon: LucideIcon }> = {
  working: { tone: 'good', icon: CircleCheck },
  reconnecting: { tone: 'warn', icon: RefreshCw },
  not_linked: { tone: 'bad', icon: CircleX },
  stuck: { tone: 'bad', icon: CircleX },
  banned: { tone: 'bad', icon: Ban },
  never_linked: { tone: 'warn', icon: CircleDashed },
  token_lost: { tone: 'bad', icon: CircleX },
  unpaid: { tone: 'bad', icon: CircleX },
  not_receiving: { tone: 'bad', icon: CircleAlert },
  checking: { tone: 'quiet', icon: Loader2 },
  unknown: { tone: 'quiet', icon: CircleHelp },
};

export const JOB_ICONS: Record<Job, LucideIcon> = {
  inbox: MessageSquarePlus,
  broadcast: Megaphone,
  automation: Zap,
  flow: GitBranch,
  api: Plug,
  ai_reply: Bot,
};

/** A number's state in words, with an icon: never by colour alone. */
export function StatusPill({
  state,
  className,
}: {
  state: NumberState;
  className?: string;
}) {
  const t = useTranslations('Settings.waHub.state');
  const { tone, icon: Icon } = STATE_LOOK[state];
  return (
    <span
      className={cn(
        'inline-flex w-fit items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap',
        TONE_SOFT[tone],
        className
      )}
    >
      <Icon
        aria-hidden
        className={cn(
          'size-3.5 shrink-0',
          state === 'checking' && 'animate-spin'
        )}
      />
      {t(state)}
    </span>
  );
}

/** A white card of the page; `label` names it for a screen reader. */
export function Panel({
  children,
  className,
  labelledBy,
}: {
  children: ReactNode;
  className?: string;
  labelledBy?: string;
}) {
  return (
    <section
      aria-labelledby={labelledBy}
      className={cn(
        'bg-card text-card-foreground ring-foreground/10 rounded-xl shadow-xs ring-1',
        className
      )}
    >
      {children}
    </section>
  );
}

/** One figure: what it counts, then the number. */
export function Figure({
  label,
  value,
  loading = false,
  warn = false,
}: {
  label: string;
  value: ReactNode;
  loading?: boolean;
  warn?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd
        className={cn(
          'mt-0.5 text-xl font-semibold tabular-nums',
          warn ? 'text-destructive' : 'text-foreground'
        )}
      >
        {loading ? (
          <span className="bg-muted mt-1 block h-5 w-12 animate-pulse rounded" />
        ) : (
          value
        )}
      </dd>
    </div>
  );
}

const METER_TONE = {
  fine: { track: 'bg-primary-soft-2', fill: 'bg-primary' },
  near: { track: 'bg-warning/20', fill: 'bg-warning' },
  reached: { track: 'bg-destructive/20', fill: 'bg-destructive' },
} as const;

/** How much of a number's daily limit of new chats is used. */
export function LimitMeter({
  today,
  className,
}: {
  today: Pick<NumberToday, 'newChats' | 'limit'>;
  className?: string;
}) {
  const t = useTranslations('Settings.waHub');
  const { newChats, limit } = today;
  if (limit === null) return null;
  const level = limitLevel(today);
  const share = limit > 0 ? Math.min(1, newChats / limit) : 1;
  const { track, fill } = METER_TONE[level];
  return (
    <span
      role="meter"
      aria-label={t('list.newChats')}
      aria-valuemin={0}
      aria-valuemax={limit}
      aria-valuenow={Math.min(newChats, limit)}
      aria-valuetext={t('ofLimit', { count: newChats, limit })}
      className={cn(
        'block h-1.5 w-full overflow-hidden rounded-full',
        track,
        className
      )}
    >
      <span
        className={cn('block h-full rounded-full', fill)}
        style={{ width: `${share * 100}%` }}
      />
    </span>
  );
}

/** Times the way the page says them, in the workspace's own time zone. */
export function useWhen() {
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const day = (d: Date) =>
    format.dateTime(d, { year: 'numeric', month: 'short', day: 'numeric' });
  return {
    /** "Fri, 18 Dec, 14:05 (3 days ago)" */
    long(iso: string): string {
      const at = new Date(iso);
      const when = format.dateTime(at, {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
      return `${when} (${format.relativeTime(at, now)})`;
    },
    /** "14:05" today, "18 Dec" before. */
    short(iso: string): string {
      const at = new Date(iso);
      return day(at) === day(now)
        ? format.dateTime(at, { hour: '2-digit', minute: '2-digit' })
        : format.dateTime(at, { day: 'numeric', month: 'short' });
    },
    time(at: Date): string {
      return format.dateTime(at, { hour: '2-digit', minute: '2-digit' });
    },
  };
}

/**
 * A part most admins never need, closed until it is asked for. What is
 * inside is first drawn when it opens, so its reads cost nothing before.
 */
export function Fold({
  id,
  icon: Icon,
  title,
  hint,
  open,
  onOpenChange,
  children,
}: {
  id?: string;
  icon: LucideIcon;
  title: string;
  hint: string;
  /** Opened by the page itself (a "fix" button leads here). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const isOpen = open ?? ownOpen;
  const [drawn, setDrawn] = useState(isOpen);
  if (isOpen && !drawn) setDrawn(true);
  return (
    <details
      id={id}
      open={isOpen}
      onToggle={(e) => {
        const next = e.currentTarget.open;
        setOwnOpen(next);
        onOpenChange?.(next);
      }}
      className="group/fold bg-card text-card-foreground ring-foreground/10 scroll-mt-4 rounded-xl shadow-xs ring-1"
    >
      <summary className="focus-visible:ring-ring/50 hover:bg-card-2 flex cursor-pointer list-none items-center gap-3 rounded-xl px-4 py-3.5 outline-none focus-visible:ring-3 [&::-webkit-details-marker]:hidden">
        <Icon aria-hidden className="text-muted-foreground size-4 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="text-foreground block text-sm font-semibold">
            {title}
          </span>
          <span className="text-muted-foreground block text-xs">{hint}</span>
        </span>
        <ChevronDown
          aria-hidden
          className="text-muted-foreground size-4 shrink-0 transition-transform group-open/fold:rotate-180"
        />
      </summary>
      {drawn ? (
        <div className="border-border border-t px-4 py-4">{children}</div>
      ) : null}
    </details>
  );
}

/** Whapi's own site, where its channels are linked, renewed and paid. */
export const WHAPI_PANEL = 'https://panel.whapi.cloud';

/** What to do, one numbered line after the other. */
export function Steps({ steps }: { steps: ReactNode[] }) {
  return (
    <ol className="space-y-2">
      {steps.map((step, i) => (
        <li key={i} className="text-foreground flex gap-3 text-sm">
          <span
            aria-hidden
            className="bg-primary-soft text-primary flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
          >
            {i + 1}
          </span>
          <span className="min-w-0 pt-0.5">{step}</span>
        </li>
      ))}
    </ol>
  );
}

/** A number's own page: a real address, so it also opens in a new tab. */
export function numberHref(id: string): string {
  return `/settings?tab=whatsapp&channel=${encodeURIComponent(id)}`;
}
