'use client';

import { AlertTriangle, CircleCheck, CircleSlash } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  gatewayHeadroom,
  level,
  numberRunState,
  sortNumbers,
} from '@/lib/server-monitor/format';
import type { ServiceSample } from '@/lib/server-monitor/snapshot';
import type { MonitorGatewayView } from '@/lib/server-monitor/view-types';

import { MagnitudeBar } from './magnitude-bar';
import { LevelNote, Meter } from './meter';
import type { MonitorFormat } from './use-monitor-format';

/** At or under this many, the headroom line asks for higher limits. */
const ALMOST_FULL = 2;

function LimitMeter({
  label,
  used,
  limit,
}: {
  label: string;
  used: number;
  limit: number;
}) {
  const lvl = level('limit', used, limit);
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>{label}</span>
        <LevelNote level={lvl} />
      </div>
      <Meter pct={(used / limit) * 100} level={lvl} label={label} />
    </div>
  );
}

/**
 * The gateway's limits and the memory each of the workspace's OpenWA
 * numbers uses there. Labels come from the response and are rendered as
 * plain text.
 */
export function NumbersCard({
  gateway,
  services,
  cores,
  memberName,
  fmt,
  behind = null,
}: {
  gateway: MonitorGatewayView;
  services: ServiceSample[];
  /** The server's cores: a number's CPU is shown as a share of them. */
  cores: number;
  memberName: (userId: string) => string;
  fmt: MonitorFormat;
  /**
   * Set when the numbers' figures are more than three rounds older than
   * the snapshot: when they were measured on the browser's clock, and the
   * instant to count from.
   */
  behind?: { at: Date; now: Date } | null;
}) {
  const t = useTranslations('Settings.serverMonitor');
  const format = useFormatter();
  const service = gateway.service
    ? services.find((s) => s.key === gateway.service)
    : undefined;
  const headroom = service ? gatewayHeadroom(gateway, service) : null;
  const numbers = sortNumbers(gateway.numbers);
  const largest = Math.max(
    0,
    ...numbers.filter((n) => n.running).map((n) => n.mem ?? 0)
  );

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-sm font-medium">{t('numbers')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        {service ? (
          <div className="space-y-3">
            <div className="grid gap-4 sm:grid-cols-2">
              {service.memLimit !== null ? (
                <LimitMeter
                  label={t('gatewayMemory', {
                    used: fmt.bytes(service.mem),
                    limit: fmt.bytes(service.memLimit),
                  })}
                  used={service.mem}
                  limit={service.memLimit}
                />
              ) : null}
              {service.tasks !== null && service.tasksLimit !== null ? (
                <LimitMeter
                  label={t('gatewayTasks', {
                    used: fmt.count(service.tasks),
                    limit: fmt.count(service.tasksLimit),
                  })}
                  used={service.tasks}
                  limit={service.tasksLimit}
                />
              ) : null}
            </div>
            {headroom === null ? null : headroom <= ALMOST_FULL ? (
              <p className="text-warning flex items-start gap-2 text-sm">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                {t('almostFull')}
              </p>
            ) : (
              <p className="text-muted-foreground text-sm">
                {t('headroom', { count: headroom })}
              </p>
            )}
          </div>
        ) : null}

        <ul className="divide-border divide-y">
          {numbers.map((n) => {
            const state = numberRunState(n);
            const title =
              n.label.trim() ||
              (n.personal ? t('unnamedPersonal') : t('unnamedNumber'));
            return (
              <li
                key={n.configId}
                className="grid gap-x-4 gap-y-2 py-3 first:pt-0 sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_auto] sm:items-center"
              >
                <div className="min-w-0 space-y-1">
                  <p className="truncate text-sm font-medium">{title}</p>
                  <div className="text-muted-foreground flex flex-wrap items-center gap-1.5 text-xs">
                    {state === 'linkedNotRunning' ? (
                      // Saved as linked, yet no browser: it should be running.
                      <span className="text-warning inline-flex items-center gap-1 font-medium">
                        <AlertTriangle
                          className="size-3.5 shrink-0"
                          aria-hidden
                        />
                        {t('linkedNotRunning')}
                      </span>
                    ) : n.status === 'connected' ? (
                      <Badge
                        variant="secondary"
                        className="bg-success-soft text-success"
                      >
                        <CircleCheck aria-hidden />
                        {t('linked')}
                      </Badge>
                    ) : (
                      <Badge
                        variant="secondary"
                        className="text-muted-foreground"
                      >
                        <CircleSlash aria-hidden />
                        {t('notLinked')}
                      </Badge>
                    )}
                    {n.personal ? (
                      <>
                        <Badge variant="outline">{t('personal')}</Badge>
                        {n.ownerUserId ? (
                          <span className="truncate">
                            {memberName(n.ownerUserId)}
                          </span>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
                {state === 'running' && n.mem !== null ? (
                  <>
                    <div className="flex items-center gap-3">
                      <MagnitudeBar
                        pct={largest > 0 ? (n.mem / largest) * 100 : 0}
                      />
                      <span className="shrink-0 text-sm">
                        {fmt.bytes(n.mem)}
                      </span>
                    </div>
                    <div className="text-muted-foreground flex gap-3 text-xs sm:justify-end">
                      {n.procs !== null ? (
                        <span>{t('processes', { count: n.procs })}</span>
                      ) : null}
                      {n.cpuPct !== null ? (
                        <span>
                          {t('numberCpu', {
                            pct: fmt.cpuShare(n.cpuPct, cores),
                          })}
                        </span>
                      ) : null}
                    </div>
                  </>
                ) : state === 'notRunning' ? (
                  <p className="text-muted-foreground text-sm sm:col-span-2">
                    {t('notRunning')}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>

        <dl className="space-y-1 text-sm">
          {gateway.others.count > 0 ? (
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">{t('otherNumbers')}</dt>
              <dd>
                {t('otherNumbersDetail', {
                  count: gateway.others.count,
                  mem: fmt.bytes(gateway.others.mem),
                })}
              </dd>
            </div>
          ) : null}
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">{t('gatewayItself')}</dt>
            <dd>{fmt.bytes(gateway.otherMem)}</dd>
          </div>
        </dl>

        <div className="text-muted-foreground space-y-1 text-xs">
          <p>{t('providerNote')}</p>
          {behind ? (
            <p className="text-warning flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              {t('measuredBehind', {
                ago: format.relativeTime(behind.at, behind.now),
              })}
            </p>
          ) : (
            <p>{t('measuredNote')}</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
