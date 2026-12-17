/**
 * Staff alerts (migration 415): the Settings page's pure view logic, so
 * it can be tested without a DOM. Nothing here talks to the network.
 */
import type { Department } from '@/lib/auth/departments';
import { extractVariableKeys } from '@/lib/whatsapp/template-validators';

import {
  isStaffAlertTemplateUsable,
  type StaffAlertTemplateFields,
} from './template-check';
import {
  STAFF_ALERT_DEFAULT_TIME_ZONE,
  STAFF_ALERT_DEFAULTS,
  STAFF_ALERT_ERRORS,
  STAFF_ALERT_PLACEHOLDERS,
  STAFF_ALERT_ROLES,
  type AutomationNumberInfo,
  type IsoWeekday,
  type StaffAlertPreviewPerson,
  type StaffAlertRun,
  type StaffAlertSend,
  type StaffAlertRule,
  type StaffAlertRuleInput,
  type StaffAlertRole,
  type StaffAlertVars,
} from './types';

/** A new rule: the defaults, off, with the caller's default message. */
export function newDraft(
  name: string,
  messageText: string
): StaffAlertRuleInput {
  return {
    ...STAFF_ALERT_DEFAULTS,
    days: [...STAFF_ALERT_DEFAULTS.days],
    roles: [...STAFF_ALERT_DEFAULTS.roles],
    team_ids: [],
    departments: [],
    user_ids: [],
    exclude_user_ids: [],
    template_params: [],
    name,
    channel_id: null,
    message_text: messageText,
  };
}

/** A stored rule as the editor's input (drops the server's fields). */
export function ruleToInput(rule: StaffAlertRule): StaffAlertRuleInput {
  return {
    name: rule.name,
    enabled: rule.enabled,
    kind: rule.kind,
    check_time: rule.check_time,
    count_from: rule.count_from,
    days: [...rule.days],
    min_count: rule.min_count,
    count_outgoing: rule.count_outgoing,
    count_internal: rule.count_internal,
    count_incoming: rule.count_incoming,
    count_unanswered: rule.count_unanswered,
    company_numbers_only: rule.company_numbers_only,
    roles: [...rule.roles],
    team_ids: [...rule.team_ids],
    departments: [...rule.departments],
    user_ids: [...rule.user_ids],
    exclude_user_ids: [...rule.exclude_user_ids],
    require_extension: rule.require_extension,
    only_if_seen_today: rule.only_if_seen_today,
    channel_id: rule.channel_id,
    message_text: rule.message_text,
    template_id: rule.template_id,
    template_params: [...rule.template_params],
  };
}

/** A copy to open in the editor: "<name> (copy)", switched off. */
export function duplicateInput(
  rule: StaffAlertRule,
  copyName: (name: string) => string
): StaffAlertRuleInput {
  return { ...ruleToInput(rule), name: copyName(rule.name), enabled: false };
}

export type DaysSummary =
  | { key: 'everyDay' }
  | { key: 'weekdays' }
  | { key: 'monToSat' }
  | { key: 'list'; days: IsoWeekday[] };

/** How a rule's days read: every day, Mon–Fri, Mon–Sat, or a list. */
export function daysSummary(days: readonly IsoWeekday[]): DaysSummary {
  const set = [...new Set(days)].sort((a, b) => a - b);
  const is = (want: number[]) =>
    set.length === want.length && set.every((d, i) => d === want[i]);
  if (is([1, 2, 3, 4, 5, 6, 7])) return { key: 'everyDay' };
  if (is([1, 2, 3, 4, 5])) return { key: 'weekdays' };
  if (is([1, 2, 3, 4, 5, 6])) return { key: 'monToSat' };
  return { key: 'list', days: set };
}

/** Add or remove a day, keeping the list ascending. */
export function toggleDay(
  days: readonly IsoWeekday[],
  day: IsoWeekday
): IsoWeekday[] {
  const next = days.includes(day)
    ? days.filter((d) => d !== day)
    : [...days, day];
  return [...new Set(next)].sort((a, b) => a - b);
}

export interface WhoSummary {
  /** No who-filter: every staff role, no team/department/person/exclusion
   *  (the extension and seen-today conditions are reported separately). */
  everyone: boolean;
  /** Roles named only when not all of them are chosen. */
  roles: StaffAlertRole[];
  teams: number;
  departments: Department[];
  people: number;
  excluded: number;
  /** A calls rule that skips people without a phone extension. */
  extensionOnly: boolean;
  /** Only people who used the CRM today. */
  seenTodayOnly: boolean;
}

/** The data behind "Everyone with a number" or the filters chosen. */
export function whoSummary(
  rule: Pick<
    StaffAlertRuleInput,
    | 'roles'
    | 'team_ids'
    | 'departments'
    | 'user_ids'
    | 'exclude_user_ids'
    | 'kind'
    | 'require_extension'
    | 'only_if_seen_today'
  >,
  allRoles: readonly StaffAlertRole[] = STAFF_ALERT_DEFAULTS.roles
): WhoSummary {
  const allChosen = allRoles.every((r) => rule.roles.includes(r));
  const roles = allChosen ? [] : [...rule.roles];
  const out = {
    roles,
    teams: rule.team_ids.length,
    departments: [...rule.departments],
    people: rule.user_ids.length,
    excluded: rule.exclude_user_ids.length,
    // The extension check only applies to a calls rule.
    extensionOnly: rule.kind === 'calls' && rule.require_extension,
    // The SQL ignores it on a CRM rule (a switched kind keeps the flag).
    seenTodayOnly: rule.kind !== 'crm' && rule.only_if_seen_today,
  };
  return {
    ...out,
    everyone:
      roles.length === 0 &&
      out.teams === 0 &&
      out.departments.length === 0 &&
      out.people === 0 &&
      out.excluded === 0,
  };
}

// ---- The Settings panel: last run, log, preview groups --------------------

/** The zone if Intl knows it, else the workspace default. */
export function safeTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return STAFF_ALERT_DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return timeZone;
  } catch {
    return STAFF_ALERT_DEFAULT_TIME_ZONE;
  }
}

function zonedParts(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTimeZone(timeZone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

/** The workspace-local day of an instant, 'YYYY-MM-DD'. */
export function zonedDate(at: Date, timeZone: string): string {
  return zonedParts(at, timeZone).date;
}

/** The workspace-local time of an instant, 'HH:MM' (24-hour). */
export function zonedTime(at: Date, timeZone: string): string {
  return zonedParts(at, timeZone).time;
}

export type LastRunSummary =
  | { key: 'never' }
  | { key: 'today'; time: string; count: number }
  | { key: 'onDate'; at: string; time: string; count: number };

/** "Today at 10:31 · 4 messages", "<date> at …" or "Not run yet". */
export function lastRunSummary(
  run: Pick<StaffAlertRun, 'ran_at' | 'matched'> | null | undefined,
  now: Date,
  timeZone: string
): LastRunSummary {
  const at = run ? new Date(run.ran_at) : null;
  if (!run || !at || Number.isNaN(at.getTime())) return { key: 'never' };
  const time = zonedTime(at, timeZone);
  if (zonedDate(at, timeZone) === zonedDate(now, timeZone)) {
    return { key: 'today', time, count: run.matched };
  }
  return { key: 'onDate', at: run.ran_at, time, count: run.matched };
}

/** The log newest first (created_at, then id for a stable order). */
export function sortSendsNewestFirst<
  T extends Pick<StaffAlertSend, 'id' | 'created_at'>,
>(sends: readonly T[]): T[] {
  return [...sends].sort((a, b) => {
    const d = Date.parse(b.created_at) - Date.parse(a.created_at);
    if (d !== 0 && !Number.isNaN(d)) return d;
    return b.id.localeCompare(a.id);
  });
}

/** Why a send failed or was skipped, as an error key; null otherwise. */
export function sendReason(
  send: Pick<StaffAlertSend, 'status' | 'error'>
): { key: string; detail: string | null } | null {
  if (send.status !== 'failed' && send.status !== 'skipped') return null;
  return errorMessageKey(send.error);
}

export interface PreviewGroups<T> {
  /** The condition holds and they have a number: a message would go. */
  send: T[];
  /** The condition holds but they have no personal number. */
  noNumber: T[];
  /** They already met the rule. */
  notMatched: T[];
}

/** The preview's three groups, each by name. */
export function previewGroups<
  T extends Pick<
    StaffAlertPreviewPerson,
    'matched' | 'has_number' | 'full_name'
  >,
>(people: readonly T[]): PreviewGroups<T> {
  const byName = (a: T, b: T) => a.full_name.localeCompare(b.full_name);
  return {
    send: people.filter((p) => p.matched && p.has_number).sort(byName),
    noNumber: people.filter((p) => p.matched && !p.has_number).sort(byName),
    notMatched: people.filter((p) => !p.matched).sort(byName),
  };
}

/** Members a rule can reach: active, with a staff role (never a bank guest). */
export function activeStaffMembers<T extends AudienceMember>(
  members: readonly T[]
): T[] {
  const staff: readonly string[] = STAFF_ALERT_ROLES;
  return members.filter((m) => !m.deactivated_at && staff.includes(m.role));
}

/** "{n} of {total} people have a personal WhatsApp number". */
export function numberCoverage(members: readonly AudienceMember[]): {
  withNumber: number;
  total: number;
} {
  const active = activeStaffMembers(members);
  return {
    withNumber: active.filter((m) => !!m.whatsapp_number?.trim()).length,
    total: active.length,
  };
}

/** A weekday's short name in a locale (1 Monday … 7 Sunday). */
export function weekdayLabel(day: IsoWeekday, locale: string): string {
  // 2024-01-01 was a Monday.
  const at = new Date(Date.UTC(2024, 0, day));
  return new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    timeZone: 'UTC',
  }).format(at);
}

/** Insert `{key}` at the caret (or over the selection); the new caret. */
export function insertPlaceholder(
  text: string,
  key: string,
  start: number,
  end: number = start
): { text: string; caret: number } {
  const from = Math.max(0, Math.min(start, text.length));
  const to = Math.max(from, Math.min(end, text.length));
  const token = `{${key}}`;
  return {
    text: text.slice(0, from) + token + text.slice(to),
    caret: from + token.length,
  };
}

const KNOWN = new Set<string>(STAFF_ALERT_PLACEHOLDERS);

/** One pass over `{key}`: known keys filled, anything else left as is. */
export function renderPreview(text: string, vars: StaffAlertVars): string {
  return text.replace(/\{([a-z_]+)\}/g, (whole, key: string) =>
    KNOWN.has(key) ? vars[key as keyof StaffAlertVars] : whole
  );
}

/** Sample values for the editor's live preview. */
export function sampleVars(args: {
  fullName: string;
  rule: Pick<
    StaffAlertRuleInput,
    'name' | 'min_count' | 'check_time' | 'count_from'
  >;
  today: Date;
}): StaffAlertVars {
  const name = args.fullName.trim();
  const d = args.today;
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    name,
    first_name: name.split(/\s+/)[0] ?? '',
    count: '0',
    minimum: String(args.rule.min_count),
    time: args.rule.check_time,
    since: args.rule.count_from,
    date: `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`,
    rule: args.rule.name,
  };
}

/** How many `{{n}}` / named variables a template body carries. */
export function templateVariableCount(body: string | null | undefined): number {
  return body ? new Set(extractVariableKeys(body)).size : 0;
}

/** `code: detail` → its parts; a bare code has no detail. */
export function splitError(raw: string | null | undefined): {
  code: string;
  detail: string | null;
} {
  const value = (raw ?? '').trim();
  const at = value.indexOf(':');
  if (at < 0) return { code: value, detail: null };
  const detail = value.slice(at + 1).trim();
  return { code: value.slice(0, at).trim(), detail: detail || null };
}

export interface ChannelLike {
  id: string;
  provider: 'whapi' | 'meta' | 'openwa';
  label: string | null;
  is_personal: boolean;
  status: string;
  /** Whapi/OpenWA: the number the session runs on; Meta: an opaque id. */
  phone_number_id?: string | null;
  waba_id?: string | null;
}

export interface CompanyNumberOption {
  id: string;
  label: string;
  provider: ChannelLike['provider'];
  connected: boolean;
  /** Meta sends a template; Whapi and OpenWA send free text. */
  usesTemplate: boolean;
}

/** The sending numbers a rule may use: company numbers only. */
export function companyNumberOptions(
  channels: readonly ChannelLike[]
): CompanyNumberOption[] {
  return channels
    .filter((c) => !c.is_personal)
    .map((c) => ({
      id: c.id,
      label:
        c.label?.trim() ||
        (c.provider === 'meta' ? '' : (c.phone_number_id?.trim() ?? '')) ||
        c.id.slice(0, 8),
      provider: c.provider,
      connected: c.status === 'connected',
      usesTemplate: c.provider === 'meta',
    }));
}

export type RuleWarning =
  | 'no_channel'
  /** Another connected number sends meanwhile (any-number.ts). */
  | 'channel_disconnected'
  | 'no_stand_in'
  /** The number for automatic messages is down and no other may send. */
  | 'automation_disconnected'
  | 'template_missing'
  | 'no_message';

export interface TemplateLike extends StaffAlertTemplateFields {
  id: string;
}

export type AutomationNumberState =
  | 'none'
  /** Added, but no phone has scanned its code: it sends nothing yet. */
  | 'unlinked'
  | 'connected'
  | 'disconnected';

export function automationNumberState(
  number: AutomationNumberInfo | null | undefined
): AutomationNumberState {
  if (!number) return 'none';
  return number.linked ? number.status : 'unlinked';
}

/** What the page calls the number the messages go from; null without one. */
export function automationNumberName(
  number: AutomationNumberInfo | null | undefined
): string | null {
  if (!number?.linked) return null;
  return (
    number.label?.trim() || automationPhone(number) || number.id.slice(0, 8)
  );
}

/** That number while it is the one sending; null while others do. */
export function automationNumberSending(
  number: AutomationNumberInfo | null | undefined
): string | null {
  return automationNumberState(number) === 'disconnected' && number?.fallback
    ? null
    : automationNumberName(number);
}

/** The To submit card's sentence on where its summary goes out from. */
export function toSubmitDescriptionKey(
  number: AutomationNumberInfo | null | undefined
) {
  switch (automationNumberState(number)) {
    case 'connected':
      return 'descriptionFrom';
    case 'disconnected':
      return number?.fallback ? 'descriptionOthers' : 'descriptionWaits';
    default:
      return 'description';
  }
}

/** '+971…', or null until a phone has linked. */
export function automationPhone(
  number: Pick<AutomationNumberInfo, 'phone'>
): string | null {
  const digits = number.phone?.trim().replace(/^\+/, '');
  return digits ? `+${digits}` : null;
}

/**
 * What stops a rule from sending, as the card shows it. With a linked
 * number for automatic messages the rule's own number does not matter;
 * its text or template still does (any-number.ts sends its words).
 */
export function ruleWarnings(
  rule: Pick<
    StaffAlertRuleInput,
    'enabled' | 'channel_id' | 'template_id' | 'message_text'
  >,
  options: readonly CompanyNumberOption[],
  templates: readonly TemplateLike[],
  automation: AutomationNumberInfo | null = null
): RuleWarning[] {
  const channel = options.find((o) => o.id === rule.channel_id);
  const state = automationNumberState(automation);
  const ownNumber = state === 'none' || state === 'unlinked';
  if (!channel && ownNumber) return ['no_channel'];
  const out: RuleWarning[] = [];
  if (state === 'disconnected' && !automation?.fallback && rule.enabled) {
    out.push('automation_disconnected');
  }
  if (ownNumber && channel && !channel.connected) {
    out.push(
      options.some((o) => o.connected && !o.usesTemplate)
        ? 'channel_disconnected'
        : 'no_stand_in'
    );
  }
  const usesTemplate = channel
    ? channel.usesTemplate
    : !!rule.template_id && !rule.message_text.trim();
  if (usesTemplate) {
    const t = templates.find((x) => x.id === rule.template_id);
    // The sender's rule (template-check.ts): Meta refuses the rest.
    if (!t || !isStaffAlertTemplateUsable(t)) out.push('template_missing');
  } else if (!rule.message_text.trim()) {
    out.push('no_message');
  }
  return out;
}

export interface AudienceMember {
  user_id: string;
  role: string;
  deactivated_at: string | null;
  department?: Department;
  whatsapp_number?: string | null;
}

/**
 * People with a number the rule's roles/teams/departments/people match,
 * from the members list. Extension and "opened the CRM today" are
 * server checks (the preview), not counted here.
 */
export function audienceCount(
  rule: Pick<
    StaffAlertRuleInput,
    | 'roles'
    | 'team_ids'
    | 'departments'
    | 'user_ids'
    | 'exclude_user_ids'
    | 'kind'
    | 'require_extension'
    | 'only_if_seen_today'
  >,
  members: readonly AudienceMember[],
  teamMembers: ReadonlyMap<string, readonly string[]>
): number {
  const inTeams = new Set(
    rule.team_ids.flatMap((id) => [...(teamMembers.get(id) ?? [])])
  );
  return members.filter((m) => {
    if (m.deactivated_at || !m.whatsapp_number) return false;
    if (!(rule.roles as readonly string[]).includes(m.role)) return false;
    if (rule.team_ids.length > 0 && !inTeams.has(m.user_id)) return false;
    if (
      rule.departments.length > 0 &&
      !rule.departments.includes(m.department ?? 'sales')
    )
      return false;
    if (rule.user_ids.length > 0 && !rule.user_ids.includes(m.user_id))
      return false;
    return !rule.exclude_user_ids.includes(m.user_id);
  }).length;
}

/** Codes besides STAFF_ALERT_ERRORS: of the API, the client and 451. */
export const STAFF_ALERT_EXTRA_ERRORS = [
  // Approved, not funded: the bell rang, there was no number to write to.
  'bell_only',
  'no_own_number',
  'too_many_tests',
  'network',
] as const;

/**
 * The catalogue key (under `StaffAlerts.errors`) for an error a send,
 * the log or an API call returned, and its detail. A code the page does
 * not know becomes `unknown`, with the whole text as the detail.
 */
export function errorMessageKey(raw: string | null | undefined): {
  key: string;
  detail: string | null;
} {
  const { code, detail } = splitError(raw);
  const known: readonly string[] = [
    ...STAFF_ALERT_ERRORS,
    ...STAFF_ALERT_EXTRA_ERRORS,
  ];
  if (known.includes(code)) return { key: code, detail };
  const whole = (raw ?? '').trim();
  return { key: 'unknown', detail: whole || null };
}
