'use client';

import { AlertTriangle, OctagonAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';

import type { Level } from '@/lib/server-monitor/format';
import { cn } from '@/lib/utils';

/**
 * Fill and track per level. The track is a lighter step of the fill's own
 * colour; the status colours appear only at a warning or critical level,
 * and then always beside a `LevelNote` (an icon and a word).
 */
const TONES: Record<Level, { fill: string; track: string }> = {
  ok: { fill: 'bg-chart-1', track: 'bg-chart-1/15' },
  warning: { fill: 'bg-warning', track: 'bg-warning-soft' },
  critical: { fill: 'bg-destructive', track: 'bg-destructive-soft' },
};

/** A thin (8 px) bar of a share against a whole or a limit. */
export function Meter({
  pct,
  level = 'ok',
  label,
  className,
}: {
  /** 0 to 100. */
  pct: number;
  level?: Level;
  label: string;
  className?: string;
}) {
  // A share against a zero limit is NaN or Infinity; a bar must never be
  // drawn from those ("width: NaN%"), so it reads as empty.
  const value = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
  const tone = TONES[level];
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value)}
      className={cn(
        'h-2 w-full overflow-hidden rounded-full',
        tone.track,
        className
      )}
    >
      <div
        className={cn('h-full rounded-full', tone.fill)}
        style={{ width: `${value}%` }}
      />
    </div>
  );
}

/** The icon and word that go with a warning or critical figure. */
export function LevelNote({
  level,
  className,
}: {
  level: Level;
  className?: string;
}) {
  const t = useTranslations('Settings.serverMonitor');
  if (level === 'ok') return null;
  const critical = level === 'critical';
  const Icon = critical ? OctagonAlert : AlertTriangle;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 text-xs font-medium',
        critical ? 'text-destructive' : 'text-warning',
        className
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {critical ? t('levelCritical') : t('levelWarning')}
    </span>
  );
}
