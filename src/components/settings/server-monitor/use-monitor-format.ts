'use client';

import { useFormatter, useTranslations } from 'next-intl';

import { formatBytes } from '@/lib/server-monitor/format';

/**
 * The screen's number formats, all through next-intl so Arabic and Korean
 * get their own digits and separators: sizes in binary units, shares of
 * 100, counts and clock times.
 */
export function useMonitorFormat() {
  const t = useTranslations('Settings.serverMonitor');
  const format = useFormatter();

  const sizeNumber = (n: number) =>
    format.number(formatBytes(n).value, { maximumFractionDigits: 1 });

  /** "9.6 GB". */
  const bytes = (n: number): string =>
    t(`bytes.${formatBytes(n).unit}`, { value: sizeNumber(n) });

  return {
    bytes,
    /**
     * "34" when `n` takes the same unit as `other`, else "512 MB", for
     * "34 of 78 GB".
     */
    bytesBeside(n: number, other: number): string {
      return formatBytes(n).unit === formatBytes(other).unit
        ? sizeNumber(n)
        : bytes(n);
    },
    /** 0 to 100 → "17%", no decimals. */
    pct(n: number): string {
      return format.number(n / 100, {
        style: 'percent',
        maximumFractionDigits: 0,
      });
    },
    count(n: number): string {
      return format.number(n);
    },
    /** One decimal: a load average. */
    decimal(n: number): string {
      return format.number(n, { maximumFractionDigits: 1 });
    },
    clock(at: number): string {
      return format.dateTime(new Date(at), {
        hour: '2-digit',
        minute: '2-digit',
      });
    },
    dateTime(at: number): string {
      return format.dateTime(new Date(at), {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
    },
  };
}

export type MonitorFormat = ReturnType<typeof useMonitorFormat>;
