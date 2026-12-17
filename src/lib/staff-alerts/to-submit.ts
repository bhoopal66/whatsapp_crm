/**
 * Cases that stay in To submit (migration 438): the settings and what the
 * banner names. The WhatsApp summary's words are in to-submit-message.ts.
 * Pure.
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

/** A case a banner names. */
export interface BannerCase {
  id: string;
  company: string;
  /** '' for a case without a bank. */
  bank: string;
  /** Since when it has had that status; null: not known. */
  since: string | null;
  /** Whose case it is, when that person has left and their team leader
   * reads the banner instead (446). */
  agent?: string | null;
}

/** `to_submit_banner()`: an admin's (`over` in days) or a coordinator's (hours). */
export interface ToSubmitBannerData {
  admin: boolean;
  over: number;
  cases: BannerCase[];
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

/** An admin's own wording of the summaries (442); null: the built-in one. */
export interface ToSubmitTexts {
  coordinator_text: string | null;
  people_text: string | null;
}

/** `staff_alert_to_submit_get()`. */
export interface ToSubmitPage {
  /** Null before the first save. */
  settings: (ToSubmitSettings & ToSubmitTexts) | null;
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
export function byBank<T extends Pick<BannerCase, 'bank' | 'since'>>(
  cases: readonly T[]
): Array<{ bank: string; cases: T[] }> {
  const banks = new Map<string, T[]>();
  // Since an unknown time: before any that is known.
  const at = (c: T) => (c.since ? Date.parse(c.since) : 0);
  for (const c of [...cases].sort((a, b) => at(a) - at(b))) {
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
