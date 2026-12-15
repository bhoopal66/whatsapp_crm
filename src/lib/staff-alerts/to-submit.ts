/**
 * Cases that stay in To submit (migration 438): the settings, what the
 * banner names, and the one WhatsApp summary a day a bank's coordinators
 * and the chosen people get. Pure.
 */
import type { IsoWeekday } from './types';

/** What a send is for: `staff_alert_sends.automation` (438's CHECK). */
export type ToSubmitStep = 'to_submit_coordinators' | 'to_submit_people';

export interface ToSubmitCase {
  company: string;
  /** '' for a case without a bank. */
  bank: string;
  /** Since when the case has been in To submit. */
  since: string;
}

/** `to_submit_banner()`: an admin's (`over` in days) or a coordinator's (hours). */
export interface ToSubmitBannerData {
  admin: boolean;
  over: number;
  cases: Array<ToSubmitCase & { id: string }>;
}

/** `staff_alert_to_submit`, as the settings page reads and saves it. */
export interface ToSubmitSettings {
  enabled: boolean;
  /** Workspace time, 'HH:MM' (Postgres adds seconds). */
  send_time: string;
  days: IsoWeekday[];
  coordinator_hours: number;
  coordinator_message: boolean;
  coordinator_banner: boolean;
  people_days: number;
  people_ids: string[];
  admin_days: number;
  admin_banner: boolean;
}

/** What a first save starts from (438's column defaults agree). */
export const TO_SUBMIT_DEFAULTS: ToSubmitSettings = {
  enabled: false,
  send_time: '10:00',
  days: [1, 2, 3, 4, 5, 6],
  coordinator_hours: 24,
  coordinator_message: true,
  coordinator_banner: true,
  people_days: 3,
  people_ids: [],
  admin_days: 10,
  admin_banner: true,
};

/** The limits of 438's CHECK. */
export const TO_SUBMIT_MAX = { hours: 720, days: 365 } as const;

/** `staff_alert_to_submit_get()`. */
export interface ToSubmitPage {
  /** Null before the first save. */
  settings: ToSubmitSettings | null;
  /** Cases over each limit now. */
  over: { coordinators: number; people: number; admins: number } | null;
  /** Who would get a summary now, and of how many cases. */
  people: Array<{
    automation: ToSubmitStep;
    user_id: string;
    full_name: string | null;
    has_number: boolean;
    cases: number;
  }>;
}

/** The saved settings in one key order, or the defaults before a save. */
export function toSubmitDraft(
  saved: ToSubmitSettings | null
): ToSubmitSettings {
  if (!saved) return TO_SUBMIT_DEFAULTS;
  const draft = Object.fromEntries(
    Object.keys(TO_SUBMIT_DEFAULTS).map((key) => [
      key,
      saved[key as keyof ToSubmitSettings],
    ])
  ) as unknown as ToSubmitSettings;
  return { ...draft, send_time: saved.send_time.slice(0, 5) };
}

/** The arguments of `staff_alert_to_submit_save`: `p_` and the column. */
export function toSubmitSaveArgs(s: ToSubmitSettings): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(s).map(([key, value]) => [`p_${key}`, value])
  );
}

/** Whether a draft can be saved: whole numbers in range, at least a day. */
export function toSubmitSettingsOk(s: ToSubmitSettings): boolean {
  const within = (n: number, max: number) =>
    Number.isInteger(n) && n >= 1 && n <= max;
  return (
    s.days.length > 0 &&
    within(s.coordinator_hours, TO_SUBMIT_MAX.hours) &&
    within(s.people_days, TO_SUBMIT_MAX.days) &&
    within(s.admin_days, TO_SUBMIT_MAX.days)
  );
}

/** The bank with the most cases first; in each, the longest waiting first. */
export function byBank<T extends ToSubmitCase>(
  cases: readonly T[]
): Array<{ bank: string; cases: T[] }> {
  const banks = new Map<string, T[]>();
  for (const c of [...cases].sort(
    (a, b) => Date.parse(a.since) - Date.parse(b.since)
  )) {
    const list = banks.get(c.bank);
    if (list) list.push(c);
    else banks.set(c.bank, [c]);
  }
  return [...banks]
    .map(([bank, list]) => ({ bank, cases: list }))
    .sort(
      (a, b) => b.cases.length - a.cases.length || a.bank.localeCompare(b.bank)
    );
}

/** How long a case has waited: whole hours on its first day, then days. */
export function waited(
  since: string,
  now: Date
): { unit: 'hours' | 'days'; n: number } {
  const hours = Math.max(
    0,
    Math.floor((now.getTime() - Date.parse(since)) / 3_600_000)
  );
  return hours < 24
    ? { unit: 'hours', n: hours }
    : { unit: 'days', n: Math.floor(hours / 24) };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Room for the cases; the app's other texts stay under 4,096 too. */
const LIST_MAX = 3_500;

/**
 * The summary as WhatsApp text, in English like every staff alert. A list
 * that would not fit ends with how many more there are.
 */
export function toSubmitText(args: {
  step: ToSubmitStep;
  /** Hours for a coordinator, days for a chosen person. */
  over: number;
  fullName: string | null;
  cases: readonly ToSubmitCase[];
  now: Date;
  /** The app's address, '' when it has none configured. */
  appUrl: string;
}): string {
  const n = args.cases.length;
  const first = (args.fullName ?? '').trim().split(/\s+/)[0];
  const coordinator = args.step === 'to_submit_coordinators';
  const lines: string[] = [];
  let listed = 0;
  let length = 0;
  for (const { bank, cases } of byBank(args.cases)) {
    let head = `\n*${bank || 'No bank'}* (${cases.length})\n`;
    for (const c of cases) {
      const w = waited(c.since, args.now);
      const name = c.company.replace(/\s+/g, ' ').trim().slice(0, 60);
      const line = `${head}• ${name}: ${plural(w.n, w.unit.slice(0, -1))}`;
      if (length + line.length > LIST_MAX) break;
      lines.push(line);
      length += line.length + 1;
      listed += 1;
      head = '';
    }
  }
  if (listed < n) lines.push(`\n…and ${n - listed} more.`);
  return [
    '*Cases waiting in To submit*',
    `${first ? `Hi ${first}, ` : ''}${plural(n, 'case')}${coordinator ? ' with your banks' : ''} ${
      n === 1 ? 'has' : 'have'
    } been in To submit for more than ${plural(args.over, coordinator ? 'hour' : 'day')}.`,
    ...lines,
    ...(args.appUrl ? [`\nOpen them in the CRM: ${args.appUrl}/cases`] : []),
  ].join('\n');
}

/**
 * What the log keeps of a summary that went out: how many cases per bank
 * and from which number. No customer's name, so erasing a customer has
 * nothing to find here.
 */
export function toSubmitLogText(
  cases: readonly ToSubmitCase[],
  number: string
): string {
  const banks = byBank(cases).map(
    (b) => `${b.bank || 'No bank'} ${b.cases.length}`
  );
  return `Summary of ${plural(cases.length, 'case')}: ${banks.join(', ')}. Sent from ${number}.`.slice(
    0,
    4096
  );
}
