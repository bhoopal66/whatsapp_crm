/**
 * Staff alerts (migration 415): the Settings page's pure view logic, so
 * it can be tested without a DOM. Nothing here talks to the network.
 */
import type { Department } from '@/lib/auth/departments';
import { extractVariableKeys } from '@/lib/whatsapp/template-validators';
import {
  STAFF_ALERT_DEFAULTS,
  STAFF_ALERT_ERRORS,
  STAFF_ALERT_PLACEHOLDERS,
  type IsoWeekday,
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
  /** No narrowing at all: every staff role, no team/department/person. */
  everyone: boolean;
  /** Roles named only when not all of them are chosen. */
  roles: StaffAlertRole[];
  teams: number;
  departments: Department[];
  people: number;
  excluded: number;
}

/** The data behind "Everyone with a number" or the filters chosen. */
export function whoSummary(
  rule: Pick<
    StaffAlertRuleInput,
    'roles' | 'team_ids' | 'departments' | 'user_ids' | 'exclude_user_ids'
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
        (c.provider === 'meta' ? '' : (c.waba_id ?? '')) ||
        c.id.slice(0, 8),
      provider: c.provider,
      connected: c.status === 'connected',
      usesTemplate: c.provider === 'meta',
    }));
}

export type RuleWarning =
  'no_channel' | 'channel_disconnected' | 'template_missing' | 'no_message';

export interface TemplateLike {
  id: string;
  status: string;
  category: string;
}

/** Is this an approved Utility template (case-insensitive)? */
export function isApprovedUtility(t: TemplateLike): boolean {
  return (
    t.status.toUpperCase() === 'APPROVED' &&
    t.category.toUpperCase() === 'UTILITY'
  );
}

/** What stops a rule from sending, as the card shows it. */
export function ruleWarnings(
  rule: Pick<
    StaffAlertRuleInput,
    'channel_id' | 'template_id' | 'message_text'
  >,
  options: readonly CompanyNumberOption[],
  templates: readonly TemplateLike[]
): RuleWarning[] {
  const channel = options.find((o) => o.id === rule.channel_id);
  if (!channel) return ['no_channel'];
  const out: RuleWarning[] = [];
  if (!channel.connected) out.push('channel_disconnected');
  if (channel.usesTemplate) {
    const t = templates.find((x) => x.id === rule.template_id);
    if (!t || !isApprovedUtility(t)) out.push('template_missing');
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
    'roles' | 'team_ids' | 'departments' | 'user_ids' | 'exclude_user_ids'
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

/** Codes besides STAFF_ALERT_ERRORS that the API or the client return. */
export const STAFF_ALERT_EXTRA_ERRORS = [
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
