'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { RefreshCw, Search } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  CALL_METRICS,
  CALL_REPORT_TABS,
  NO_TEAM,
  type CallReportParams,
} from '@/lib/pbx/call-matrix-params';
import { cn } from '@/lib/utils';
import { CustomDays, FIELD, PeriodNav, type DayDraft } from './report-dates';
import {
  showsTeams,
  type ReportChange,
  type ReportControls,
} from './report-url';
import { Segmented } from './segmented';

const SEARCH_MS = 200;

/** Answers at once; the report follows when the typing pauses. */
function SearchField({
  value,
  onChange,
}: {
  value: string;
  onChange: (q: string) => void;
}) {
  const t = useTranslations('CallReports.toolbar');
  const [text, setText] = useState(value);
  /** The last one handed on, and the last one the URL said. */
  const [sent, setSent] = useState(value);
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    // Emptied from outside ("Clear the filters", a link). Any other value
    // is this field's own, arriving while more is typed.
    if (value === '' && sent !== '') {
      setText('');
      setSent('');
    }
  }
  useEffect(() => {
    const q = text.trim();
    if (q === sent) return;
    const timer = setTimeout(() => {
      setSent(q);
      onChange(q);
    }, SEARCH_MS);
    return () => clearTimeout(timer);
  }, [text, sent, onChange]);
  return (
    <div className="relative min-w-40 flex-1 sm:max-w-64">
      <Search
        className="text-muted-foreground pointer-events-none absolute start-2 top-1/2 size-4 -translate-y-1/2"
        aria-hidden
      />
      <Input
        type="search"
        aria-label={t('search')}
        placeholder={t('search')}
        maxLength={80}
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="ps-8"
      />
    </div>
  );
}

export interface ReportToolbarProps {
  /** Those that hold for this reader (`effectiveParams`). */
  params: CallReportParams;
  controls: ReportControls;
  today: string;
  timeZone: string;
  /** When the figures shown landed; null before any. */
  at: number | null;
  loading: boolean;
  /** The last refresh failed; older figures are shown. */
  refreshFailed: boolean;
  hideEmpty: boolean;
  onHideEmpty: (hide: boolean) => void;
  onChange: (change: ReportChange) => void;
  onSearch: (q: string) => void;
  onRefresh: () => void;
  /** Export and print. */
  actions?: ReactNode;
}

export function ReportToolbar({
  params: p,
  controls,
  today,
  timeZone,
  at,
  loading,
  refreshFailed,
  hideEmpty,
  onHideEmpty,
  onChange,
  onSearch,
  onRefresh,
  actions,
}: ReportToolbarProps) {
  const t = useTranslations('CallReports');
  const locale = useLocale();
  // Here, so that a look at another tab does not lose them.
  const [draft, setDraft] = useState<DayDraft>({
    from: p.from ?? '',
    to: p.to ?? '',
  });
  const time =
    at === null
      ? null
      : new Intl.DateTimeFormat(locale, {
          timeZone,
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        }).format(at);

  const tabs = (
    <nav
      aria-label={t('tabsLabel')}
      className="flex max-w-full gap-1 overflow-x-auto"
    >
      {CALL_REPORT_TABS.map((tab) => (
        <button
          key={tab}
          type="button"
          aria-current={p.tab === tab ? 'page' : undefined}
          onClick={() => p.tab !== tab && onChange({ tab })}
          className={cn(
            'focus-visible:ring-ring -mb-px border-b-2 px-3 py-2 text-sm whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-inset',
            p.tab === tab
              ? 'border-primary text-foreground font-medium'
              : 'text-muted-foreground hover:text-foreground border-transparent'
          )}
        >
          {t(`tabs.${tab}`)}
        </button>
      ))}
    </nav>
  );
  if (p.tab === 'analysis')
    return <div className="border-border border-b">{tabs}</div>;

  const byHour = p.tab === 'day' || (p.tab === 'week' && p.by === 'hour');
  return (
    <div className="space-y-3">
      <div className="border-border flex flex-wrap items-end justify-between gap-x-3 gap-y-2 border-b">
        {tabs}
        <div className="flex flex-wrap items-center gap-1.5 pb-1.5">
          {time && (
            <span
              className={cn(
                'px-1 text-xs',
                refreshFailed ? 'text-warning' : 'text-muted-foreground'
              )}
            >
              {t(
                refreshFailed ? 'toolbar.refreshFailed' : 'toolbar.updatedAt',
                {
                  time,
                }
              )}
            </span>
          )}
          <Button variant="outline" disabled={loading} onClick={onRefresh}>
            <RefreshCw className={cn(loading && 'animate-spin')} aria-hidden />
            <span className="max-sm:sr-only">{t('toolbar.refresh')}</span>
          </Button>
          {actions}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {p.tab === 'custom' ? (
          <CustomDays draft={draft} setDraft={setDraft} onChange={onChange} />
        ) : (
          <PeriodNav
            key={p.tab}
            tab={p.tab}
            date={p.date}
            today={today}
            onChange={onChange}
          />
        )}
        {controls.people && (
          <>
            {controls.rows && (
              <Segmented
                label={t('toolbar.rows')}
                value={p.rows}
                choices={[
                  { value: 'people', label: t('toolbar.people') },
                  { value: 'teams', label: t('toolbar.teams') },
                ]}
                onChange={(rows) => onChange({ rows })}
              />
            )}
            {showsTeams(controls) && (
              <select
                aria-label={t('toolbar.team')}
                value={p.team ?? ''}
                onChange={(e) => onChange({ team: e.target.value || null })}
                className={cn(FIELD, 'max-w-56')}
              >
                <option value="">{t('toolbar.allTeams')}</option>
                {controls.teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
                {controls.noTeam && (
                  <option value={NO_TEAM}>{t('toolbar.noTeam')}</option>
                )}
              </select>
            )}
            <SearchField value={p.q} onChange={onSearch} />
            <label className="text-muted-foreground flex cursor-pointer items-center gap-2 text-xs">
              <Checkbox
                checked={hideEmpty}
                onCheckedChange={(on) => onHideEmpty(on)}
              />
              {t('toolbar.hideEmpty')}
            </label>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Segmented
          label={t('metric.label')}
          value={p.metric}
          choices={CALL_METRICS.map((m) => ({
            value: m,
            label: t(`metric.${m}`),
          }))}
          onChange={(metric) => onChange({ metric })}
        />
        {p.tab === 'week' && (
          <Segmented
            label={t('toolbar.columns')}
            value={p.by === 'hour' ? 'hour' : 'day'}
            choices={[
              { value: 'day', label: t('toolbar.byDay') },
              { value: 'hour', label: t('toolbar.byHour') },
            ]}
            onChange={(by) => onChange({ by })}
          />
        )}
        {p.tab === 'month' && (
          <Segmented
            label={t('toolbar.columns')}
            value={p.by === 'week' ? 'week' : 'day'}
            choices={[
              { value: 'day', label: t('toolbar.byDay') },
              { value: 'week', label: t('toolbar.byWeek') },
            ]}
            onChange={(by) => onChange({ by })}
          />
        )}
        {byHour && (
          <Segmented
            label={t('toolbar.hours')}
            value={p.hours}
            choices={[
              { value: 'work', label: t('toolbar.work') },
              { value: 'all', label: t('toolbar.allHours') },
            ]}
            onChange={(hours) => onChange({ hours })}
          />
        )}
      </div>
    </div>
  );
}
