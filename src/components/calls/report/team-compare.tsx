'use client';

import { useLocale, useTranslations } from 'next-intl';

import type { CallMetric } from '@/lib/pbx/call-matrix-params';
import { formatMetric, type MatrixRow } from '@/lib/pbx/call-matrix-view';
import { teamBars } from '@/lib/pbx/call-report-extras';

/** A bar a team; a click filters the report to it. */
export function TeamCompare({
  teams,
  metric,
  onTeam,
}: {
  /** The teams' subtotal rows (matrixView with rows: 'teams'). */
  teams: MatrixRow[];
  metric: CallMetric;
  /** A team id, or NO_TEAM. */
  onTeam: (team: string) => void;
}) {
  const t = useTranslations('CallReportExtras.teams');
  const locale = useLocale();
  const n = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const value = (v: number) => formatMetric(v, metric, n.format);
  if (teams.length < 2) return null;
  return (
    <section className="border-border bg-card rounded-xl border p-4">
      <h2 className="text-sm font-semibold">{t('title')}</h2>
      <p className="text-muted-foreground mb-2 text-xs">
        {t('hint', { metric: t(`metric.${metric}`) })}
      </p>
      <ul className="space-y-1">
        {teamBars(teams, metric).map((b) => (
          <li key={b.id}>
            <button
              type="button"
              onClick={() => onTeam(b.id)}
              className="hover:bg-muted focus-visible:ring-ring w-full rounded-md px-1.5 py-1.5 text-start text-sm outline-none focus-visible:ring-2"
            >
              <span className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 truncate font-medium">
                  <bdi>{b.name ?? t('noTeam')}</bdi>
                </span>
                <span className="shrink-0 font-semibold tabular-nums">
                  {value(b.total)}
                </span>
              </span>
              <span
                aria-hidden
                className="bg-muted my-1 block h-2 overflow-hidden rounded-full"
              >
                <span
                  className="bg-primary block h-full rounded-full"
                  style={{ width: `${b.share * 100}%` }}
                />
              </span>
              <span className="text-muted-foreground flex flex-wrap justify-between gap-x-3 text-xs tabular-nums">
                <span>
                  {t('members', { members: b.members, active: b.active })}
                </span>
                <span>
                  {t('perPerson', {
                    value: b.perPerson === null ? '—' : value(b.perPerson),
                  })}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
