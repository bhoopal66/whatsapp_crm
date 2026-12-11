/**
 * Staff alerts (415): the rule the editor posts, checked the way 415's
 * CHECK constraints check it, so a bad rule is refused with the field
 * that is wrong instead of a database error. Pure.
 *
 * A key the body leaves out takes STAFF_ALERT_DEFAULTS' value; name and
 * channel_id have no default and are required, message_text starts empty.
 */
import { DEPARTMENTS } from '@/lib/auth/departments';
import type { WhatsAppProvider } from '@/lib/whatsapp/channels';
import { extractVariableKeys } from '@/lib/whatsapp/template-validators';

import {
  staffAlertTemplateProblem,
  type StaffAlertTemplateFields,
  type StaffAlertTemplateProblem,
} from './template-check';
import {
  ISO_WEEKDAYS,
  STAFF_ALERT_DEFAULTS,
  STAFF_ALERT_KINDS,
  STAFF_ALERT_LIMITS,
  STAFF_ALERT_PLACEHOLDERS,
  STAFF_ALERT_ROLES,
  type StaffAlertRuleInput,
} from './types';

export type StaffAlertCheck<T = undefined> =
  | (T extends undefined ? { ok: true } : { ok: true; value: T })
  | { ok: false; field: string; error: string };

class Refusal extends Error {
  constructor(
    readonly field: string,
    message: string
  ) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/;

function oneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (list as readonly string[]).includes(v);
}

function bool(body: Record<string, unknown>, key: keyof StaffAlertRuleInput) {
  const v =
    body[key] === undefined ? STAFF_ALERT_DEFAULTS[key as never] : body[key];
  if (typeof v !== 'boolean')
    throw new Refusal(key, `${key} must be true or false.`);
  return v;
}

function time(body: Record<string, unknown>, key: 'check_time' | 'count_from') {
  const v = body[key] === undefined ? STAFF_ALERT_DEFAULTS[key] : body[key];
  const m = typeof v === 'string' ? TIME.exec(v) : null;
  if (!m) throw new Refusal(key, `${key} must be a time like 10:30.`);
  return `${m[1]}:${m[2]}`;
}

function uniqueList<T>(
  key: string,
  v: unknown,
  ok: (x: unknown) => x is T
): T[] {
  if (!Array.isArray(v)) throw new Refusal(key, `${key} must be a list.`);
  if (!v.every(ok))
    throw new Refusal(key, `${key} holds a value that is not allowed.`);
  if (new Set(v).size !== v.length)
    throw new Refusal(key, `${key} lists a value twice.`);
  return v;
}

function uuidList(
  body: Record<string, unknown>,
  key: 'team_ids' | 'user_ids' | 'exclude_user_ids'
) {
  const raw = body[key] === undefined ? [] : body[key];
  const isId = (x: unknown): x is string =>
    typeof x === 'string' && UUID.test(x);
  const list = uniqueList(
    key,
    Array.isArray(raw)
      ? raw.map((x) => (typeof x === 'string' ? x.toLowerCase() : x))
      : raw,
    isId
  );
  if (list.length > STAFF_ALERT_LIMITS.listMax) {
    throw new Refusal(
      key,
      `${key} may hold at most ${STAFF_ALERT_LIMITS.listMax} entries.`
    );
  }
  return list;
}

function parse(body: Record<string, unknown>): StaffAlertRuleInput {
  const d = STAFF_ALERT_DEFAULTS;
  const pick = (key: keyof typeof d) =>
    body[key] === undefined ? d[key] : body[key];

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length < 1 || name.length > STAFF_ALERT_LIMITS.nameMax) {
    throw new Refusal(
      'name',
      `name must be 1 to ${STAFF_ALERT_LIMITS.nameMax} characters.`
    );
  }

  const enabled = bool(body, 'enabled');
  const kind = pick('kind');
  if (!oneOf(STAFF_ALERT_KINDS, kind))
    throw new Refusal('kind', 'kind is not one of calls, messages or crm.');

  const check_time = time(body, 'check_time');
  const count_from = time(body, 'count_from');
  if (count_from >= check_time)
    throw new Refusal('count_from', 'count_from must be before check_time.');

  const days = uniqueList(
    'days',
    pick('days'),
    (x): x is (typeof ISO_WEEKDAYS)[number] =>
      (ISO_WEEKDAYS as readonly unknown[]).includes(x)
  );
  if (days.length === 0)
    throw new Refusal('days', 'days must hold at least one day.');

  let min_count = 1;
  if (kind !== 'crm') {
    const v = pick('min_count');
    if (
      typeof v !== 'number' ||
      !Number.isInteger(v) ||
      v < 1 ||
      v > STAFF_ALERT_LIMITS.minCountMax
    ) {
      throw new Refusal(
        'min_count',
        `min_count must be a whole number from 1 to ${STAFF_ALERT_LIMITS.minCountMax}.`
      );
    }
    min_count = v;
  }

  const count_outgoing = bool(body, 'count_outgoing');
  const count_internal = bool(body, 'count_internal');
  const count_incoming = bool(body, 'count_incoming');
  const count_unanswered = bool(body, 'count_unanswered');
  if (
    kind === 'calls' &&
    !count_outgoing &&
    !count_internal &&
    !count_incoming
  ) {
    throw new Refusal(
      'count_outgoing',
      'A calls rule must count outgoing, internal or incoming calls.'
    );
  }
  const company_numbers_only = bool(body, 'company_numbers_only');
  const require_extension = bool(body, 'require_extension');
  const only_if_seen_today = bool(body, 'only_if_seen_today');

  const roles = uniqueList(
    'roles',
    pick('roles'),
    (x): x is (typeof STAFF_ALERT_ROLES)[number] => oneOf(STAFF_ALERT_ROLES, x)
  );
  if (roles.length === 0)
    throw new Refusal('roles', 'roles must hold at least one role.');
  const departments = uniqueList(
    'departments',
    pick('departments'),
    (x): x is (typeof DEPARTMENTS)[number] => oneOf(DEPARTMENTS, x)
  );

  const team_ids = uuidList(body, 'team_ids');
  const user_ids = uuidList(body, 'user_ids');
  const exclude_user_ids = uuidList(body, 'exclude_user_ids');

  const channel_id = body.channel_id;
  if (typeof channel_id !== 'string' || !UUID.test(channel_id)) {
    throw new Refusal('channel_id', 'channel_id must name a sending number.');
  }

  const rawText = body.message_text === undefined ? '' : body.message_text;
  if (typeof rawText !== 'string')
    throw new Refusal('message_text', 'message_text must be text.');
  const message_text = rawText.trim();
  if (message_text.length > STAFF_ALERT_LIMITS.messageMax) {
    throw new Refusal(
      'message_text',
      `message_text may be at most ${STAFF_ALERT_LIMITS.messageMax} characters.`
    );
  }

  const template_id = pick('template_id');
  if (
    template_id !== null &&
    (typeof template_id !== 'string' || !UUID.test(template_id))
  ) {
    throw new Refusal(
      'template_id',
      'template_id must name a template or be null.'
    );
  }

  const template_params = pick('template_params');
  if (
    !Array.isArray(template_params) ||
    !template_params.every((x) => oneOf(STAFF_ALERT_PLACEHOLDERS, x))
  ) {
    throw new Refusal(
      'template_params',
      'template_params holds a value that is not a placeholder.'
    );
  }
  if (template_params.length > STAFF_ALERT_LIMITS.templateParamsMax) {
    throw new Refusal(
      'template_params',
      `template_params may hold at most ${STAFF_ALERT_LIMITS.templateParamsMax} values.`
    );
  }

  return {
    name,
    enabled,
    kind,
    check_time,
    count_from,
    days: [...days].sort((a, b) => a - b),
    min_count,
    count_outgoing,
    count_internal,
    count_incoming,
    count_unanswered,
    company_numbers_only,
    roles,
    team_ids,
    departments,
    user_ids,
    exclude_user_ids,
    require_extension,
    only_if_seen_today,
    channel_id: channel_id.toLowerCase(),
    message_text,
    template_id: template_id === null ? null : template_id.toLowerCase(),
    template_params,
  };
}

export function parseStaffAlertRuleInput(
  body: unknown
): StaffAlertCheck<StaffAlertRuleInput> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, field: 'body', error: 'The rule must be an object.' };
  }
  try {
    return { ok: true, value: parse(body as Record<string, unknown>) };
  } catch (err) {
    if (err instanceof Refusal)
      return { ok: false, field: err.field, error: err.message };
    throw err;
  }
}

/** The template a Meta rule names, as the API reads it (`message_templates`). */
export type StaffAlertTemplateCheck = StaffAlertTemplateFields & {
  account_id: string;
};

/** Why a template cannot be used, as one sentence (save refusal and log). */
export const STAFF_ALERT_TEMPLATE_PROBLEM_TEXT: Record<
  StaffAlertTemplateProblem,
  string
> = {
  not_approved_utility: 'The template must be an approved Utility template.',
  header_needs_value:
    'The template header needs a value of its own (a variable or a missing media file), which a staff alert cannot fill.',
  button_needs_value:
    'A link button of the template needs a value of its own, which a staff alert cannot fill.',
  too_many_variables: `The template has more than ${STAFF_ALERT_LIMITS.templateParamsMax} values.`,
};

/**
 * The rule against its sending number and template: a company number of
 * this workspace; on Meta a template of the workspace a staff alert can
 * send (template-check.ts) with one value per distinct body variable; on
 * a linked-device number a text and no template.
 */
export function checkSendConfig(
  input: StaffAlertRuleInput,
  ctx: {
    channel: {
      accountId: string;
      provider: WhatsAppProvider;
      isPersonal: boolean;
    } | null;
    template: StaffAlertTemplateCheck | null;
    accountId: string;
  }
): StaffAlertCheck {
  const { channel, template, accountId } = ctx;
  if (!channel || channel.accountId !== accountId || channel.isPersonal) {
    return {
      ok: false,
      field: 'channel_id',
      error: 'Pick a company number of this workspace.',
    };
  }
  const provider = channel.provider;
  switch (provider) {
    case 'meta': {
      if (!template || template.account_id !== accountId) {
        return {
          ok: false,
          field: 'template_id',
          error: 'A Meta number needs a template of this workspace.',
        };
      }
      const problem = staffAlertTemplateProblem(template);
      if (problem) {
        return {
          ok: false,
          field: 'template_id',
          error: STAFF_ALERT_TEMPLATE_PROBLEM_TEXT[problem],
        };
      }
      const variables = extractVariableKeys(template.body_text ?? '').length;
      if (input.template_params.length !== variables) {
        return {
          ok: false,
          field: 'template_params',
          error: `The template has ${variables} values; give one placeholder for each.`,
        };
      }
      return { ok: true };
    }
    case 'whapi':
    case 'openwa':
      if (!input.message_text.trim()) {
        return {
          ok: false,
          field: 'message_text',
          error: 'Write the message to send.',
        };
      }
      if (input.template_id !== null) {
        return {
          ok: false,
          field: 'template_id',
          error: 'This number sends a text, not a template.',
        };
      }
      return { ok: true };
    default: {
      const never: never = provider;
      return {
        ok: false,
        field: 'channel_id',
        error: `Unknown provider ${String(never)}.`,
      };
    }
  }
}
