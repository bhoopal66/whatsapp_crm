/**
 * Staff alerts (415): the workspace clock. Team activity's saved time
 * zone when it is a valid IANA name, else STAFF_ALERT_DEFAULT_TIME_ZONE;
 * 415's private.staff_alert_tz decides the same way in SQL.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { isValidTimeZone } from '@/lib/team-activity/limits';

import { STAFF_ALERT_DEFAULT_TIME_ZONE } from './types';

/**
 * The workspace's time zone. A failed read (or no row) falls back to the
 * default, as the SQL does; the error is logged without the row.
 */
export async function staffAlertTimeZone(
  supabase: SupabaseClient,
  accountId: string
): Promise<string> {
  const { data, error } = await supabase
    .from('team_activity_settings')
    .select('timezone')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) {
    console.warn('[staff-alerts] time zone read failed:', error.code);
    return STAFF_ALERT_DEFAULT_TIME_ZONE;
  }
  const raw = (data as { timezone?: unknown } | null)?.timezone;
  return typeof raw === 'string' && isValidTimeZone(raw)
    ? raw
    : STAFF_ALERT_DEFAULT_TIME_ZONE;
}

function wallClock(zone: string, at: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const n = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  return {
    year: n('year'),
    month: n('month'),
    day: n('day'),
    hour: n('hour'),
    minute: n('minute'),
    second: n('second'),
  };
}

/** The local date in `zone` at `now`, 'YYYY-MM-DD'. */
export function localDateIn(zone: string, now: Date): string {
  const { year, month, day } = wallClock(zone, now);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`;
}

/** How far `zone`'s wall clock is ahead of UTC at `at`, in ms. */
function offsetMs(zone: string, at: Date): number {
  const w = wallClock(zone, at);
  const asUtc = Date.UTC(
    w.year,
    w.month - 1,
    w.day,
    w.hour,
    w.minute,
    w.second
  );
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant the local day containing `now` began in `zone`. */
export function startOfLocalDay(zone: string, now: Date): Date {
  const { year, month, day } = wallClock(zone, now);
  const midnight = Date.UTC(year, month - 1, day);
  let at = midnight - offsetMs(zone, new Date(midnight));
  // Across a change of offset the first guess is off by the change.
  const again = midnight - offsetMs(zone, new Date(at));
  if (
    again !== at &&
    localDateIn(zone, new Date(again)) === localDateIn(zone, now)
  ) {
    at = again;
  }
  return new Date(at);
}
