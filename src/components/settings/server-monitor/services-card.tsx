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
import { level, serviceLabelKey } from '@/lib/server-monitor/format';
import type { ServiceSample } from '@/lib/server-monitor/snapshot';

import { LevelNote, Meter } from './meter';
import type { MonitorFormat } from './use-monitor-format';

const DASH = '–';

function ServiceRow({
  service: s,
  cores,
  fmt,
}: {
  service: ServiceSample;
  cores: number;
  fmt: MonitorFormat;
}) {
  const t = useTranslations('Settings.serverMonitor');
  const key = serviceLabelKey(s.key);
  // A known service's friendly name, else its own name in the same type:
  // a long one wraps rather than pushing the table wider than a phone.
  const name = key ? t(key) : s.key;

  let memory = <span className="tabular-nums">{fmt.bytes(s.mem)}</span>;
  // A bar only against a limit the service has: against the whole
  // server's memory every row drew an almost empty bar.
  if (s.memLimit !== null) {
    const lvl = level('limit', s.mem, s.memLimit);
    const text = t('memOfLimit', {
      used: fmt.bytes(s.mem),
      limit: fmt.bytes(s.memLimit),
    });
    memory = (
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="tabular-nums">{text}</span>
          <LevelNote level={lvl} />
        </div>
        <Meter
          pct={s.memLimit > 0 ? (s.mem / s.memLimit) * 100 : 0}
          level={lvl}
          label={`${name}: ${text}`}
        />
      </div>
    );
  }

  return (
    <TableRow>
      <TableCell className="wrap-anywhere whitespace-normal">{name}</TableCell>
      <TableCell className="whitespace-normal">{memory}</TableCell>
      <TableCell className="text-end tabular-nums">
        {s.cpuPct === null ? DASH : fmt.cpuShare(s.cpuPct, cores)}
      </TableCell>
    </TableRow>
  );
}

/**
 * What each container and unit uses: the services the screen has a name
 * for first, heaviest first, then the other containers under their own
 * names. CPU is a share of the whole server, like the CPU tile.
 */
export function ServicesCard({
  services,
  cores,
  fmt,
}: {
  services: ServiceSample[];
  cores: number;
  fmt: MonitorFormat;
}) {
  const t = useTranslations('Settings.serverMonitor');
  const byMem = [...services].sort((a, b) => b.mem - a.mem);
  const named = byMem.filter((s) => serviceLabelKey(s.key) !== null);
  const others = byMem.filter((s) => serviceLabelKey(s.key) === null);
  const row = (s: ServiceSample) => (
    <ServiceRow
      key={`${s.kind}:${s.key}`}
      service={s}
      cores={cores}
      fmt={fmt}
    />
  );

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-sm font-medium">{t('services')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('colService')}</TableHead>
              <TableHead>{t('colMemory')}</TableHead>
              <TableHead className="text-end">{t('colCpu')}</TableHead>
            </TableRow>
          </TableHeader>
          {named.length > 0 ? <TableBody>{named.map(row)}</TableBody> : null}
          {others.length > 0 ? (
            <TableBody>
              <TableRow className="border-t hover:bg-transparent">
                <TableHead
                  colSpan={3}
                  scope="colgroup"
                  className="text-muted-foreground h-auto pt-4 text-xs"
                >
                  {t('otherContainers')}
                </TableHead>
              </TableRow>
              {others.map(row)}
            </TableBody>
          ) : null}
        </Table>
        <p className="text-muted-foreground text-xs">
          {t('cpuShareNote', { cores })}
        </p>
      </CardContent>
    </Card>
  );
}
