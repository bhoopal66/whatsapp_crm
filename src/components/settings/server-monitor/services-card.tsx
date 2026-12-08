'use client';

import { useTranslations } from 'next-intl';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { serviceLabelKey } from '@/lib/server-monitor/format';
import type { ServiceSample } from '@/lib/server-monitor/snapshot';

import type { MonitorFormat } from './use-monitor-format';

const DASH = '–';

/** A known service's friendly name, else its raw name in monospace. */
export function ServiceName({ name }: { name: string }) {
  const t = useTranslations('Settings.serverMonitor');
  const key = serviceLabelKey(name);
  return key ? (
    <span>{t(key)}</span>
  ) : (
    <span className="font-mono text-xs">{name}</span>
  );
}

/** What each container and unit uses, heaviest first. */
export function ServicesCard({
  services,
  memTotal,
  fmt,
}: {
  services: ServiceSample[];
  memTotal: number;
  fmt: MonitorFormat;
}) {
  const t = useTranslations('Settings.serverMonitor');
  const rows = [...services].sort((a, b) => b.mem - a.mem);

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-sm font-medium">{t('services')}</CardTitle>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('colService')}</TableHead>
              <TableHead>{t('colMemory')}</TableHead>
              <TableHead className="text-end">{t('colCpu')}</TableHead>
              <TableHead className="text-end">{t('colTasks')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((s) => {
              const share =
                memTotal > 0 ? Math.min(100, (s.mem / memTotal) * 100) : 0;
              return (
                <TableRow key={`${s.kind}:${s.key}`}>
                  <TableCell className="max-w-56 truncate">
                    <ServiceName name={s.key} />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <div
                        aria-hidden
                        className="bg-chart-1/15 h-1.5 w-20 shrink-0 overflow-hidden rounded-full"
                      >
                        <div
                          className="bg-chart-1 h-full rounded-full"
                          style={{ width: `${share}%` }}
                        />
                      </div>
                      <span className="tabular-nums">{fmt.bytes(s.mem)}</span>
                    </div>
                    {s.memLimit !== null ? (
                      <div className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                        {t('memLimit', { limit: fmt.bytes(s.memLimit) })}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-end tabular-nums">
                    {s.cpuPct === null ? DASH : fmt.pct(s.cpuPct)}
                  </TableCell>
                  <TableCell className="text-end tabular-nums">
                    {s.tasks === null
                      ? DASH
                      : s.tasksLimit !== null
                        ? t('tasksOf', {
                            tasks: fmt.count(s.tasks),
                            limit: fmt.count(s.tasksLimit),
                          })
                        : fmt.count(s.tasks)}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
