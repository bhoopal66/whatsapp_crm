'use client';

import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  level,
  memUsed,
  seriesSummary,
  uptimeShort,
  usedPct,
  volumeLabelKey,
  type Level,
} from '@/lib/server-monitor/format';
import type { VolumeSample } from '@/lib/server-monitor/snapshot';
import type { ServerMonitorView } from '@/lib/server-monitor/view-types';

import { ACCENT, MonitorLineChart, MUTED, type ChartPoint } from './line-chart';
import { LevelNote, Meter } from './meter';
import { NumbersCard } from './numbers-card';
import { ServicesCard } from './services-card';
import { useMonitorFormat, type MonitorFormat } from './use-monitor-format';

function StatTile({
  label,
  value,
  children,
}: {
  label: string;
  value?: string;
  children?: ReactNode;
}) {
  return (
    <Card size="sm">
      <CardContent className="space-y-1.5">
        <p className="text-muted-foreground text-xs font-medium">{label}</p>
        {value !== undefined ? (
          <p className="text-xl font-semibold tracking-tight">{value}</p>
        ) : null}
        {children}
      </CardContent>
    </Card>
  );
}

function VolumeName({ name }: { name: string }) {
  const t = useTranslations('Settings.serverMonitor');
  const key = volumeLabelKey(name);
  return key ? (
    <span>{t(key)}</span>
  ) : (
    <span className="font-mono text-xs">{name}</span>
  );
}

function NotAnswering() {
  const t = useTranslations('Settings.serverMonitor');
  return (
    <span className="text-warning inline-flex items-center gap-1.5 text-sm">
      <AlertTriangle className="size-4 shrink-0" aria-hidden />
      {t('notAnswering')}
    </span>
  );
}

function SystemDiskTile({
  volume,
  fmt,
}: {
  volume: VolumeSample | undefined;
  fmt: MonitorFormat;
}) {
  const t = useTranslations('Settings.serverMonitor');
  if (!volume) {
    return (
      <StatTile label={t('systemDisk')}>
        <p className="text-muted-foreground text-sm">{t('noVolume')}</p>
      </StatTile>
    );
  }
  if ('error' in volume) {
    return (
      <StatTile label={t('systemDisk')} value="–">
        <NotAnswering />
      </StatTile>
    );
  }
  const used = Math.max(0, volume.total - volume.free);
  const lvl = level('volume', volume.total, volume.free);
  return (
    <StatTile
      label={t('systemDisk')}
      value={t('diskFree', { free: fmt.bytes(volume.free) })}
    >
      <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-2 text-xs">
        <span>
          {t('diskUsedOf', {
            used: fmt.bytesBeside(used, volume.total),
            total: fmt.bytes(volume.total),
          })}
        </span>
        <LevelNote level={lvl} />
      </div>
      <Meter
        pct={usedPct(volume.total, volume.free)}
        level={lvl}
        label={t('systemDisk')}
      />
      {lvl !== 'ok' ? (
        <p className="text-muted-foreground text-xs">{t('diskKeepFree')}</p>
      ) : null}
    </StatTile>
  );
}

function MeterLine({
  label,
  pct,
  lvl,
}: {
  label: string;
  pct: number;
  lvl: Level;
}) {
  return (
    <>
      <LevelNote level={lvl} />
      <Meter pct={pct} level={lvl} label={label} />
    </>
  );
}

/**
 * Everything the screen shows once figures have arrived: rendered from a
 * `ServerMonitorView` alone, so a test can render it without a network.
 * Every name from the response (number labels, service and volume keys)
 * is plain React text.
 */
export function ServerMonitorFigures({
  view,
  memberName,
  numbersBehind = null,
}: {
  view: ServerMonitorView;
  memberName: (userId: string) => string;
  /** See `NumbersCard`'s `behind`. */
  numbersBehind?: { at: Date; now: Date } | null;
}) {
  const t = useTranslations('Settings.serverMonitor');
  const fmt = useMonitorFormat();
  const { host } = view;

  const cpuLevel = level('cpu', host.cpuPct);
  const memInUse = memUsed(host);
  const memPct = usedPct(host.memTotal, host.memAvailable);
  const memLevel = level('memory', memPct);
  // Only the volume named `system`: a NAS or backup volume must never
  // appear under the "System disk" label.
  const systemVolume = view.volumes.find((v) => v.key === 'system');
  const uptime = uptimeShort(host.uptimeS);

  const points: ChartPoint[] = view.history.map(([at, avg, peak, mem]) => ({
    at,
    avg,
    peak,
    mem,
  }));
  const cpuSummary = seriesSummary(points.map((p) => p.avg));
  const cpuPeak = seriesSummary(points.map((p) => p.peak));
  const memSummary = seriesSummary(points.map((p) => p.mem));

  return (
    <div className="space-y-4">
      {view.stale ? (
        <Alert className="border-warning/40 bg-warning-soft">
          <AlertTriangle className="text-warning" aria-hidden />
          <AlertDescription className="text-foreground">
            {t('stale', { time: fmt.dateTime(view.at) })}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label={t('cpu')} value={fmt.pct(host.cpuPct)}>
          <p className="text-muted-foreground text-xs">
            {t('cpuDetail', { cores: host.cores })}
          </p>
          <MeterLine label={t('cpu')} pct={host.cpuPct} lvl={cpuLevel} />
        </StatTile>
        <StatTile label={t('memory')} value={fmt.bytes(memInUse)}>
          <p className="text-muted-foreground text-xs">
            {t('memoryOf', { total: fmt.bytes(host.memTotal) })}
          </p>
          <MeterLine label={t('memory')} pct={memPct} lvl={memLevel} />
        </StatTile>
        <SystemDiskTile volume={systemVolume} fmt={fmt} />
        <StatTile label={t('uptime')} value={t(uptime.key, uptime.values)}>
          <p className="text-muted-foreground text-xs">
            {t('uptimeSince', {
              time: fmt.dateTime(view.at - host.uptimeS * 1000),
            })}
          </p>
        </StatTile>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <MonitorLineChart
          title={t('cpuChart')}
          data={points}
          series={[
            { key: 'avg', name: t('chartAverage'), color: ACCENT },
            { key: 'peak', name: t('chartPeak'), color: MUTED },
          ]}
          legend
          summary={
            cpuSummary && cpuPeak
              ? t('chartSummary', {
                  avg: fmt.pct(cpuSummary.avg),
                  max: fmt.pct(cpuPeak.max),
                })
              : ''
          }
          empty={t('chartEmpty')}
          fmt={fmt}
        />
        <MonitorLineChart
          title={t('memoryChart')}
          data={points}
          series={[
            { key: 'mem', name: t('chartMemory'), color: ACCENT, area: true },
          ]}
          legend={false}
          summary={
            memSummary
              ? t('chartSummary', {
                  avg: fmt.pct(memSummary.avg),
                  max: fmt.pct(memSummary.max),
                })
              : ''
          }
          empty={t('chartEmpty')}
          fmt={fmt}
        />
      </div>

      {view.volumes.length > 0 ? (
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-sm font-medium">
              {t('storage')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-3">
              {view.volumes.map((v) => (
                <li
                  key={v.key}
                  className="grid gap-x-4 gap-y-1.5 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto] sm:items-center"
                >
                  <span className="truncate text-sm">
                    <VolumeName name={v.key} />
                  </span>
                  {'error' in v ? (
                    <span className="sm:col-span-2">
                      <NotAnswering />
                    </span>
                  ) : (
                    <VolumeRow
                      name={v.key}
                      total={v.total}
                      free={v.free}
                      fmt={fmt}
                    />
                  )}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      <ServicesCard services={view.services} cores={host.cores} fmt={fmt} />

      {view.gateway ? (
        <NumbersCard
          gateway={view.gateway}
          services={view.services}
          cores={host.cores}
          memberName={memberName}
          fmt={fmt}
          behind={numbersBehind}
        />
      ) : null}

      <p className="text-muted-foreground text-xs">{t('readOnlyNote')}</p>
    </div>
  );
}

function VolumeRow({
  name,
  total,
  free,
  fmt,
}: {
  name: string;
  total: number;
  free: number;
  fmt: MonitorFormat;
}) {
  const t = useTranslations('Settings.serverMonitor');
  const used = Math.max(0, total - free);
  const lvl = level('volume', total, free);
  // The same name the row shows, so the meter is announced by it.
  const labelKey = volumeLabelKey(name);
  return (
    <>
      <Meter
        pct={usedPct(total, free)}
        level={lvl}
        label={labelKey ? t(labelKey) : name}
      />
      <span className="flex flex-wrap items-center gap-2 text-sm sm:justify-end">
        <span>
          {t('volumeUsage', {
            used: fmt.bytesBeside(used, total),
            total: fmt.bytes(total),
            free: fmt.bytes(free),
          })}
        </span>
        <LevelNote level={lvl} />
      </span>
    </>
  );
}
