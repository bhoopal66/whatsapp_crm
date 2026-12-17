/**
 * What the card of the approved cases that are not funded (451) works out
 * from what it reads: how long a customer waits, and when the first
 * message would go out. Calendar days in the workspace's time zone, as
 * `case_funding_claim` counts them. Pure.
 */
import type { IsoWeekday } from './types';
import type {
  FundingMessageStatus,
  UnfundedCustomer,
  UnfundedSettings,
} from './unfunded';
import { zonedTime } from './view';

const DAY = 86_400_000;
const utc = (ymd: string) => Date.parse(`${ymd}T00:00:00Z`);
const addDays = (ymd: string, n: number) =>
  new Date(utc(ymd) + n * DAY).toISOString().slice(0, 10);
const weekday = (ymd: string) =>
  (new Date(utc(ymd)).getUTCDay() || 7) as IsoWeekday;

/** 'YYYY-MM-DD' of a moment in a time zone. */
const zonedDate = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);

/** Calendar days since a moment, in the workspace's time zone. */
export const daysSince = (since: string, now: Date, timeZone: string) =>
  Math.max(
    0,
    (utc(zonedDate(now, timeZone)) -
      utc(zonedDate(new Date(since), timeZone))) /
      DAY
  );

/** After these the case waits again; a held one was never sent. */
const COUNTS: readonly FundingMessageStatus[] = [
  'sending',
  'sent',
  'unconfirmed',
  'failed',
];

/**
 * The day ('YYYY-MM-DD') the first customer gets a message when the switch
 * is turned on now, or null when none can be written to. Saved after the
 * day's send time, it starts on the next day.
 */
export function firstCustomerMessageDay(
  s: Pick<UnfundedSettings, 'send_time' | 'days' | 'customer_every_days'>,
  customers: readonly UnfundedCustomer[],
  now: Date,
  timeZone: string
): string | null {
  if (!s.days.length) return null;
  const today = zonedDate(now, timeZone);
  const start =
    zonedTime(now, timeZone) < s.send_time.slice(0, 5)
      ? today
      : addDays(today, 1);
  const days = customers
    .filter((c) => !c.blocked)
    .map((c) => {
      let day = [
        start,
        addDays(zonedDate(new Date(c.since), timeZone), s.customer_every_days),
        c.last && COUNTS.includes(c.last.status)
          ? addDays(c.last.date, s.customer_every_days)
          : start,
      ].reduce((a, b) => (a > b ? a : b));
      while (!s.days.includes(weekday(day))) day = addDays(day, 1);
      return day;
    });
  return days.sort()[0] ?? null;
}

/**
 * What became of the last message since the approval, or null without one.
 * A held one is tried again, unless the messages are off or its customer
 * gets none any more.
 */
export function lastMessage(
  c: Pick<UnfundedCustomer, 'since' | 'blocked' | 'last'>,
  customerOn: boolean,
  timeZone: string
): { date: string; status: FundingMessageStatus | 'awaiting_template' } | null {
  if (!c.last || c.last.date < zonedDate(new Date(c.since), timeZone))
    return null;
  const { date, status, reason } = c.last;
  if (status !== 'held') return { date, status };
  if (!customerOn || c.blocked) return { date, status: 'failed' };
  return {
    date,
    status: reason === 'awaiting_template' ? 'awaiting_template' : status,
  };
}

/** A calendar day in the reader's language. */
export const dayLabel = (ymd: string, locale: string) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeZone: 'UTC',
  }).format(utc(ymd));
