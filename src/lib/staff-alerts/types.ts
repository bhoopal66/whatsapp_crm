/**
 * Staff alerts (migration 415): automatic WhatsApp messages to a staff
 * member's personal number (member_whatsapp_numbers, 414) when a rule's
 * condition holds at its check time, e.g. "no call made by 10:30".
 *
 * This file is the contract between the SQL (415), the cron runner, the
 * API routes under /api/staff-alerts and the Settings page. A change to a
 * list here changes 415's CHECK constraints too (and the other way round).
 */
import type { Department } from '@/lib/auth/departments';
import { STAFF_ROLES } from '@/lib/auth/roles';

/** What a rule counts. `crm` = whether the person opened the CRM. */
export const STAFF_ALERT_KINDS = ['calls', 'messages', 'crm'] as const;
export type StaffAlertKind = (typeof STAFF_ALERT_KINDS)[number];

/** Roles a rule may target: staff only, never `bank_guest`. */
export const STAFF_ALERT_ROLES = STAFF_ROLES;
export type StaffAlertRole = (typeof STAFF_ALERT_ROLES)[number];

/** ISO weekday numbers, as Postgres `isodow`: 1 Monday … 7 Sunday. */
export const ISO_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export type IsoWeekday = (typeof ISO_WEEKDAYS)[number];

/**
 * Values a message can carry: `{key}` in a text message, or mapped to a
 * Meta template's `{{1}}`, `{{2}}` … in order.
 *   name        the person's full name
 *   first_name  the first word of it
 *   count       what they did in the window (calls, messages; 0/1 for crm)
 *   minimum     the rule's minimum
 *   time        the check time, HH:MM
 *   since       the start of the counted window, HH:MM
 *   date        the local date, DD/MM/YYYY
 *   rule        the rule's name
 */
export const STAFF_ALERT_PLACEHOLDERS = [
  'name',
  'first_name',
  'count',
  'minimum',
  'time',
  'since',
  'date',
  'rule',
] as const;
export type StaffAlertPlaceholder = (typeof STAFF_ALERT_PLACEHOLDERS)[number];
export type StaffAlertVars = Record<StaffAlertPlaceholder, string>;

export const STAFF_ALERT_LIMITS = {
  nameMax: 80,
  messageMax: 1000,
  minCountMax: 500,
  rulesPerWorkspace: 50,
  /** team_ids, user_ids, exclude_user_ids. */
  listMax: 200,
  templateParamsMax: 10,
  /** A check still runs this long after its time (server down, slow cron). */
  graceMinutes: 60,
  /** Sends of a gateway that did not answer are retried up to this many. */
  maxAttempts: 3,
  retryDelayMinutes: 2,
  /** A send claimed this long ago without an outcome is failed, never resent. */
  sendingStaleMinutes: 10,
  /** A queued warning older than this is stale and skipped. */
  queueExpiryMinutes: 180,
  /** Sends and runs are deleted after this many days. */
  retentionDays: 90,
  /** Test messages per workspace per day. */
  testsPerDay: 20,
} as const;

/** The workspace clock when Team activity has no time zone saved. */
export const STAFF_ALERT_DEFAULT_TIME_ZONE = 'Asia/Dubai';

/** A rule as stored (staff_alert_rules) and as the API returns it. */
export interface StaffAlertRule {
  id: string;
  account_id: string;
  name: string;
  /** New rules start off. */
  enabled: boolean;
  kind: StaffAlertKind;
  /** Local time of the check, 'HH:MM' (the API drops Postgres seconds). */
  check_time: string;
  /** Start of the counted window that day, 'HH:MM', before check_time. */
  count_from: string;
  /** Days the check runs, ascending, at least one. */
  days: IsoWeekday[];
  /** Warn when the count is below this (calls, messages); 1 for crm. */
  min_count: number;
  /** calls: outgoing (external) calls the person took part in. */
  count_outgoing: boolean;
  /** calls: internal calls the person placed or answered. */
  count_internal: boolean;
  /** calls: incoming calls the person answered. */
  count_incoming: boolean;
  /** calls: outgoing/internal calls they placed that nobody answered. */
  count_unanswered: boolean;
  /** messages: count only chats on company numbers (not personal ones). */
  company_numbers_only: boolean;
  /** Who: roles (at least one). */
  roles: StaffAlertRole[];
  /** Who: only these teams; empty = any team or none. */
  team_ids: string[];
  /** Who: only these departments; empty = any. */
  departments: Department[];
  /** Who: only these people; empty = everyone the filters above match. */
  user_ids: string[];
  /** Who: never these people. */
  exclude_user_ids: string[];
  /** Who (calls): only people with a phone extension in this workspace. */
  require_extension: boolean;
  /** Who (calls, messages): only people who opened the CRM today. */
  only_if_seen_today: boolean;
  /** A company number of this workspace (never a personal one). */
  channel_id: string | null;
  /** Linked-device numbers (Whapi, OpenWA): the text, with {placeholders}. */
  message_text: string;
  /** Meta numbers: an approved utility template of this workspace. */
  template_id: string | null;
  /** Meta: the placeholder that fills {{1}}, {{2}} … in order. */
  template_params: StaffAlertPlaceholder[];
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  /** Any save sets it; a rule saved after today's check time starts the next day it runs. */
  updated_at: string;
}

/** What the editor sends: create, replace, preview and test. */
export type StaffAlertRuleInput = Omit<
  StaffAlertRule,
  | 'id'
  | 'account_id'
  | 'created_by'
  | 'updated_by'
  | 'created_at'
  | 'updated_at'
>;

/** The values a new rule starts from (415's column defaults agree). */
export const STAFF_ALERT_DEFAULTS: Omit<
  StaffAlertRuleInput,
  'name' | 'channel_id' | 'message_text'
> = {
  enabled: false,
  kind: 'calls',
  check_time: '10:30',
  count_from: '00:00',
  // Monday to Saturday: the workspace's default business week (237).
  days: [1, 2, 3, 4, 5, 6],
  min_count: 1,
  count_outgoing: true,
  count_internal: true,
  count_incoming: true,
  count_unanswered: true,
  company_numbers_only: false,
  roles: [...STAFF_ALERT_ROLES],
  team_ids: [],
  departments: [],
  user_ids: [],
  exclude_user_ids: [],
  require_extension: true,
  only_if_seen_today: false,
  template_id: null,
  template_params: [],
};

export const STAFF_ALERT_SEND_STATUSES = [
  'queued',
  'sending',
  'sent',
  'failed',
  'skipped',
] as const;
export type StaffAlertSendStatus = (typeof STAFF_ALERT_SEND_STATUSES)[number];

/**
 * Codes in staff_alert_sends.error, alone or as `code: detail`. The
 * Settings page turns each into a sentence.
 */
export const STAFF_ALERT_ERRORS = [
  /** skipped: the rule was switched off or deleted before the send. */
  'rule_off',
  /** skipped: the person left the workspace or was deactivated. */
  'not_member',
  /** skipped: the person's personal number was removed. */
  'no_number',
  /** skipped: queued longer than queueExpiryMinutes. */
  'expired',
  /** skipped: Team activity's daily new-chat limit for the number. */
  'number_daily_limit',
  /** failed: the rule has no sending number (it was removed). */
  'no_channel',
  /** failed: the number is personal, of another workspace, or gone. */
  'channel_unusable',
  /** failed: the sending number is not connected. */
  'number_disconnected',
  /** failed: Meta number without an approved utility template. */
  'template_missing',
  /** failed: the gateway refused the message (detail says why). */
  'gateway_refused',
  /** failed after maxAttempts: the gateway did not answer. */
  'gateway_unavailable',
  /** failed: the gateway's answer was unclear; never resent. */
  'uncertain',
  /** failed: claimed but no outcome within sendingStaleMinutes; never resent. */
  'interrupted',
] as const;
export type StaffAlertError = (typeof STAFF_ALERT_ERRORS)[number];

/** One message (or attempt) in the log: staff_alert_sends. */
export interface StaffAlertSend {
  id: string;
  /** Null once the rule is deleted; rule_name keeps what it was called. */
  rule_id: string | null;
  rule_name: string;
  user_id: string;
  /** The workspace-local day the check ran for, 'YYYY-MM-DD'. */
  local_date: string;
  /** The person's count at the check. */
  observed_count: number;
  status: StaffAlertSendStatus;
  /** A "Send me a test" message from the editor. */
  is_test: boolean;
  attempts: number;
  /** The text that went out (rendered), once sent or attempted. */
  message_text: string | null;
  error: string | null;
  created_at: string;
  sent_at: string | null;
}

/** One check of one rule on one day: staff_alert_runs. */
export interface StaffAlertRun {
  rule_id: string;
  local_date: string;
  ran_at: string;
  /** People who met the condition and were queued a message. */
  matched: number;
}

// ---- API (/api/staff-alerts), owners and admins only ----------------------

/** GET /api/staff-alerts */
export interface StaffAlertsListResponse {
  rules: StaffAlertRule[];
  /** The latest run of each rule. */
  runs: StaffAlertRun[];
  /** The workspace clock every time on the page is in (IANA). */
  timezone: string;
}

/** POST /api/staff-alerts (201), PUT and PATCH /api/staff-alerts/[id] */
export interface StaffAlertRuleResponse {
  rule: StaffAlertRule;
}

/** PATCH /api/staff-alerts/[id] body: switch a rule on or off. */
export interface StaffAlertToggleInput {
  enabled: boolean;
}

/** POST /api/staff-alerts/preview: everyone the rule's "who" covers. */
export interface StaffAlertPreviewPerson {
  user_id: string;
  full_name: string;
  has_number: boolean;
  /** Their count from count_from today until now. */
  observed: number;
  /** The condition holds now (observed < min_count). */
  matched: boolean;
}

export interface StaffAlertPreviewResponse {
  people: StaffAlertPreviewPerson[];
  as_of: string;
  timezone: string;
}

/** POST /api/staff-alerts/test: the rule's message to the caller's own number. */
export interface StaffAlertTestResponse {
  status: 'sent';
  /** The text as sent (a Meta template's body with its values). */
  text: string;
  /** The number it went from, when it was not the rule's own. */
  sent_from?: string;
}

/**
 * The number only the automatic messages to staff go out from (443), as
 * its card shows it.
 */
export interface AutomationNumberInfo {
  id: string;
  label: string | null;
  /** Digits; null until a phone has linked. */
  phone: string | null;
  status: 'connected' | 'disconnected';
  /** A phone has linked at least once: the messages go from this number. */
  linked: boolean;
  /** While it cannot send, another company number may. */
  fallback: boolean;
  /** The admins' own words on it, such as which phone it is on (465). */
  note: string | null;
}

/**
 * GET /api/staff-alerts/number. Owners and admins only. `configured`:
 * this server has OpenWA, so a number can be scanned at all.
 *
 * POST `{ label? }` connects one -> `{ configId }`, 409 with code
 * `already_connected` when there is one; PATCH `{ fallback?, note? }` -> this
 * response. The scan is
 * /api/staff-alerts/number/<configId>/status and /start, removing it
 * DELETE /api/staff-alerts/number/<configId>, as /api/whatsapp/personal.
 */
export interface AutomationNumberResponse {
  configured: boolean;
  number: AutomationNumberInfo | null;
}

/** GET /api/staff-alerts/log?rule_id=<uuid>&limit=<1..200> (default 100). */
export interface StaffAlertLogResponse {
  sends: Array<StaffAlertSend & { full_name: string | null }>;
}
