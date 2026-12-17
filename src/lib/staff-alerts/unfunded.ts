/**
 * Cases the bank has approved and that are not funded yet (migration 451):
 * the settings of the two automations and what their page shows. The
 * words are in unfunded-message.ts. Pure.
 */
import type { IsoWeekday } from './types';

/** `staff_alert_unfunded`, as the settings page reads and saves it. */
export interface UnfundedSettings {
  /** Remind the person responsible. Off until an admin turns it on. */
  staff_on: boolean;
  /** Write to the customer. Off until an admin turns it on. */
  customer_on: boolean;
  /** Workspace time, 'HH:MM' (Postgres adds seconds). */
  send_time: string;
  days: IsoWeekday[];
  staff_every_days: number;
  customer_every_days: number;
  /** A customer gets at most this many messages about one approval. */
  customer_max: number;
  /** The Meta template for a chat outside its 24-hour window, or none. */
  template_name: string | null;
  template_language: string | null;
}

/** The workspace's own words; null: the built-in ones. */
export interface UnfundedTexts {
  staff_text: string | null;
  customer_text: string | null;
}

/** 451's column defaults. */
export const UNFUNDED_DEFAULTS: UnfundedSettings = {
  staff_on: false,
  customer_on: false,
  send_time: '10:00',
  days: [1, 2, 3, 4, 5, 6],
  staff_every_days: 2,
  customer_every_days: 7,
  customer_max: 8,
  template_name: null,
  template_language: null,
};

/** 451's CHECKs. A customer is never written to more than every 3 days. */
export const UNFUNDED_LIMITS = {
  staff_every_days: { min: 1, max: 30 },
  customer_every_days: { min: 3, max: 60 },
  customer_max: { min: 1, max: 52 },
} as const;

/** Why a customer gets no message, in the order they are looked at. */
export const UNFUNDED_BLOCKED = [
  'stopped',
  'loan',
  'opted_out',
  'do_not_contact',
  'no_chat',
  'max_reached',
] as const;
export type UnfundedBlocked = (typeof UNFUNDED_BLOCKED)[number];

export type FundingMessageStatus =
  'sending' | 'sent' | 'unconfirmed' | 'held' | 'failed';

/** One approved case, as the page lists it. */
export interface UnfundedCustomer {
  case_id: string;
  ref: string | null;
  company: string;
  /** '' for a case without a bank. */
  bank: string;
  /** When the bank approved it. */
  since: string;
  /** Where a message would go; null: nowhere. */
  route: 'group' | 'chat' | null;
  /** Why none goes out; null: it can. */
  blocked: UnfundedBlocked | null;
  /** Messages since the approval. */
  sent: number;
  last: {
    /** 'YYYY-MM-DD', workspace time. */
    date: string;
    status: FundingMessageStatus;
    reason: string | null;
  } | null;
}

/** `staff_alert_unfunded_get()`. */
export interface UnfundedPage {
  /** Null before the first save: both automations are off. */
  settings: (UnfundedSettings & UnfundedTexts) | null;
  /** Who is responsible for such cases now. */
  people: Array<{
    user_id: string;
    full_name: string | null;
    has_number: boolean;
    cases: number;
  }>;
  /** Such cases whose agent has no active login and no team leader. */
  unseen: number;
  /** Longest waiting first. */
  customers: UnfundedCustomer[];
}

/** `funding_reminders(p_case)`; null: nothing to show on the case. */
export interface CaseFundingReminders {
  /** Since when a person has stopped them; null: they run. */
  stopped_at: string | null;
  can_change: boolean;
  staff_on: boolean;
  /** An agent with an active login, or their team leader (446). */
  has_person: boolean;
  customer_on: boolean;
  blocked: UnfundedBlocked | null;
  sent: number;
  /** The day of the last message to the customer. */
  last: string | null;
}

/** The saved settings in one key order, or the defaults before a save. */
export function unfundedDraft(
  saved: UnfundedSettings | null
): UnfundedSettings {
  if (!saved) return UNFUNDED_DEFAULTS;
  const draft = Object.fromEntries(
    Object.keys(UNFUNDED_DEFAULTS).map((key) => [
      key,
      saved[key as keyof UnfundedSettings],
    ])
  ) as unknown as UnfundedSettings;
  return { ...draft, send_time: saved.send_time.slice(0, 5) };
}

/**
 * The edits that differ from what is saved. A template's name and language
 * are one value: either one takes the other along.
 */
export function unfundedChanges(
  saved: UnfundedSettings,
  edits: Partial<UnfundedSettings>
): Partial<UnfundedSettings> {
  const differs = (key: string) => {
    const k = key as keyof UnfundedSettings;
    return JSON.stringify(edits[k]) !== JSON.stringify(saved[k]);
  };
  const template = differs('template_name') || differs('template_language');
  return Object.fromEntries(
    Object.entries(edits).filter(([key]) =>
      key.startsWith('template_') ? template : differs(key)
    )
  );
}

/**
 * The arguments of `staff_alert_unfunded_save`: `p_` and the column. It
 * leaves what it is not given, so only a change goes in; '' is no template.
 */
export function unfundedSaveArgs(
  change: Partial<UnfundedSettings>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(change).map(([key, value]) => [`p_${key}`, value ?? ''])
  );
}

/** Whether a draft can be saved: whole numbers in range, at least a day. */
export function unfundedSettingsOk(s: UnfundedSettings): boolean {
  const within = (key: keyof typeof UNFUNDED_LIMITS) =>
    Number.isInteger(s[key]) &&
    s[key] >= UNFUNDED_LIMITS[key].min &&
    s[key] <= UNFUNDED_LIMITS[key].max;
  return (
    s.days.length > 0 &&
    within('staff_every_days') &&
    within('customer_every_days') &&
    within('customer_max')
  );
}
