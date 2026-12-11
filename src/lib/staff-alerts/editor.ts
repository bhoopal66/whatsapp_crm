/**
 * Staff alerts (migration 415): the rule editor's pure logic: client
 * validation, the kind-switch message rule, template-variable mapping and
 * the multi-select search. Nothing here touches the DOM or the network,
 * so it is tested in node (editor.test.ts).
 */
import { parseClock } from '@/lib/time-of-day';
import { extractVariableKeys } from '@/lib/whatsapp/template-validators';
import {
  STAFF_ALERT_LIMITS,
  STAFF_ALERT_PLACEHOLDERS,
  type StaffAlertKind,
  type StaffAlertPlaceholder,
  type StaffAlertRuleInput,
} from './types';
import { staffAlertTemplateProblem } from './template-check';
import {
  templateVariableCount,
  type CompanyNumberOption,
  type TemplateLike,
} from './view';

/** A form field the editor can mark, and the catalogue key it shows. */
export type EditorField =
  | 'name'
  | 'minCount'
  | 'counts'
  | 'window'
  | 'days'
  | 'roles'
  | 'channel'
  | 'message'
  | 'template'
  | 'templateParams';

export type EditorErrorKey =
  | 'nameRequired'
  | 'nameTooLong'
  | 'minCountRange'
  | 'countsRequired'
  | 'windowOrder'
  | 'daysRequired'
  | 'rolesRequired'
  | 'channelRequired'
  | 'messageRequired'
  | 'messageTooLong'
  | 'templateRequired'
  | 'templateTooManyVariables'
  | 'templateParamsIncomplete';

/** Field → the `StaffAlertsEditor.errors.<key>` to show under it. */
export type EditorErrors = Partial<Record<EditorField, EditorErrorKey>>;

export interface EditorTemplate extends TemplateLike {
  body_text: string;
}

/** 'HH:MM' → minutes after midnight; null when unreadable. */
function minutes(value: string): number | null {
  const c = parseClock(value);
  return c ? c.hour * 60 + c.minute : null;
}

/**
 * What the client refuses before a save or a test, per field. Only the
 * current sending mode is checked: a Meta number ignores the message text,
 * a linked-device number ignores the template (switching numbers keeps
 * both). An empty result means the API's own check is the only one left.
 */
export function validateDraft(
  draft: StaffAlertRuleInput,
  numbers: readonly CompanyNumberOption[],
  templates: readonly EditorTemplate[]
): EditorErrors {
  const out: EditorErrors = {};
  const name = draft.name.trim();
  if (!name) out.name = 'nameRequired';
  else if (name.length > STAFF_ALERT_LIMITS.nameMax) out.name = 'nameTooLong';

  if (
    draft.kind !== 'crm' &&
    !(
      Number.isInteger(draft.min_count) &&
      draft.min_count >= 1 &&
      draft.min_count <= STAFF_ALERT_LIMITS.minCountMax
    )
  )
    out.minCount = 'minCountRange';

  if (
    draft.kind === 'calls' &&
    !draft.count_outgoing &&
    !draft.count_internal &&
    !draft.count_incoming
  )
    out.counts = 'countsRequired';

  const from = minutes(draft.count_from);
  const check = minutes(draft.check_time);
  if (from === null || check === null || from >= check)
    out.window = 'windowOrder';

  if (draft.days.length === 0) out.days = 'daysRequired';
  if (draft.roles.length === 0) out.roles = 'rolesRequired';

  const number = numbers.find((n) => n.id === draft.channel_id);
  if (!number) {
    out.channel = 'channelRequired';
  } else if (number.usesTemplate) {
    const template = templates.find((t) => {
      if (t.id !== draft.template_id) return false;
      // The sender's rule (template-check.ts); too many variables has
      // its own message below.
      const problem = staffAlertTemplateProblem(t);
      return problem === null || problem === 'too_many_variables';
    });
    if (!template) {
      out.template = 'templateRequired';
    } else {
      const count = templateVariableCount(template.body_text);
      if (count > STAFF_ALERT_LIMITS.templateParamsMax)
        out.template = 'templateTooManyVariables';
      else if (
        draft.template_params.length !== count ||
        !draft.template_params.every(isPlaceholder)
      )
        out.templateParams = 'templateParamsIncomplete';
    }
  } else {
    const text = draft.message_text.trim();
    if (!text) out.message = 'messageRequired';
    else if (draft.message_text.length > STAFF_ALERT_LIMITS.messageMax)
      out.message = 'messageTooLong';
  }
  return out;
}

export function hasErrors(errors: EditorErrors): boolean {
  return Object.keys(errors).length > 0;
}

const KNOWN = new Set<string>(STAFF_ALERT_PLACEHOLDERS);

function isPlaceholder(value: unknown): value is StaffAlertPlaceholder {
  return typeof value === 'string' && KNOWN.has(value);
}

/**
 * Switch what a rule checks. The message becomes the new kind's default
 * only while it is still the old kind's untouched default: a text the
 * admin wrote is never replaced. A CRM rule's minimum is always 1.
 */
export function switchKind(
  draft: StaffAlertRuleInput,
  next: StaffAlertKind,
  defaultMessage: (kind: StaffAlertKind) => string
): StaffAlertRuleInput {
  if (next === draft.kind) return draft;
  const untouched = draft.message_text === defaultMessage(draft.kind);
  return {
    ...draft,
    kind: next,
    min_count: next === 'crm' ? 1 : draft.min_count,
    message_text: untouched ? defaultMessage(next) : draft.message_text,
  };
}

/**
 * An empty message on a linked-device number (or none chosen yet) starts
 * from the kind's default; a Meta number's empty text stays empty.
 */
export function seedMessage(
  draft: StaffAlertRuleInput,
  numbers: readonly CompanyNumberOption[],
  defaultMessage: (kind: StaffAlertKind) => string
): StaffAlertRuleInput {
  if (draft.message_text !== '') return draft;
  const number = numbers.find((n) => n.id === draft.channel_id);
  if (number?.usesTemplate) return draft;
  return { ...draft, message_text: defaultMessage(draft.kind) };
}

/** What a new `{{n}}` maps to first: the values a warning reads best with. */
const PARAM_ORDER: readonly StaffAlertPlaceholder[] = [
  'first_name',
  'time',
  'count',
  'minimum',
  'since',
  'date',
  'rule',
  'name',
];

/**
 * The mapping resized to a template's variable count: the existing
 * choices kept in order, cut or padded with the first values not yet
 * used (so `{{1}}` of a fresh template reads the first name).
 */
export function resizeTemplateParams(
  params: readonly StaffAlertPlaceholder[],
  count: number
): StaffAlertPlaceholder[] {
  const n = Math.max(0, Math.min(count, STAFF_ALERT_LIMITS.templateParamsMax));
  const out = params.filter(isPlaceholder).slice(0, n);
  for (const p of PARAM_ORDER) {
    if (out.length >= n) break;
    if (!out.includes(p)) out.push(p);
  }
  // More variables than distinct values: repeat the first name.
  while (out.length < n) out.push('first_name');
  return out;
}

/** Set `{{index + 1}}` to `value`, resizing to `count` first. */
export function setTemplateParam(
  params: readonly StaffAlertPlaceholder[],
  index: number,
  value: StaffAlertPlaceholder,
  count: number
): StaffAlertPlaceholder[] {
  const out = resizeTemplateParams(params, count);
  if (index >= 0 && index < out.length) out[index] = value;
  return out;
}

/** Choose a template: its id and a mapping sized to its body. */
export function chooseTemplate(
  draft: StaffAlertRuleInput,
  template: EditorTemplate
): StaffAlertRuleInput {
  return {
    ...draft,
    template_id: template.id,
    template_params: resizeTemplateParams(
      draft.template_params,
      templateVariableCount(template.body_text)
    ),
  };
}

export interface MultiSelectOption {
  id: string;
  label: string;
}

function fold(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase();
}

/**
 * The options a multi-select's search box leaves: every word of the
 * query found somewhere in the label, ignoring case and accents. An
 * empty query keeps them all.
 */
export function filterOptions<T extends MultiSelectOption>(
  options: readonly T[],
  query: string
): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...options];
  return options.filter((o) => {
    const label = fold(o.label);
    return words.every((w) => label.includes(w));
  });
}

/** Add or remove an id; adding stops at the API's list limit. */
export function toggleId<T extends string>(
  list: readonly T[],
  id: T,
  max: number = STAFF_ALERT_LIMITS.listMax
): T[] {
  if (list.includes(id)) return list.filter((x) => x !== id);
  if (list.length >= max) return [...list];
  return [...list, id];
}

/**
 * The draft as it is sent: the name trimmed, a CRM rule's minimum 1, and
 * no template unless the number is a Meta one. A linked-device number
 * (Whapi, OpenWA) is refused with a template set, and switching numbers
 * keeps the old template in the draft, so it is dropped here. Saving,
 * the preview and the test all send this one mapping.
 */
export function draftForSave(
  draft: StaffAlertRuleInput,
  numbers: readonly CompanyNumberOption[]
): StaffAlertRuleInput {
  const usesTemplate =
    numbers.find((n) => n.id === draft.channel_id)?.usesTemplate === true;
  return {
    ...draft,
    name: draft.name.trim(),
    min_count: draft.kind === 'crm' ? 1 : draft.min_count,
    template_id: usesTemplate ? draft.template_id : null,
    template_params: usesTemplate ? draft.template_params : [],
  };
}

/**
 * The distinct variable keys of a template body in the order the
 * mapping follows (`{{1}}`, `{{2}}`, then named ones such as
 * `{{customer_name}}`): the label of each mapping row.
 */
export function templateVariableKeys(
  body: string | null | undefined
): string[] {
  return body ? [...new Set(extractVariableKeys(body))] : [];
}

/**
 * The API field a 400 names → the editor field to mark and the
 * `errors.<key>` that says it in the admin's language. Null for a field
 * the editor has no message for.
 */
export function serverFieldError(
  field: string | null | undefined
): { field: EditorField; key: EditorErrorKey } | null {
  switch (field) {
    case 'name':
      return { field: 'name', key: 'nameRequired' };
    case 'min_count':
      return { field: 'minCount', key: 'minCountRange' };
    case 'count_from':
    case 'check_time':
      return { field: 'window', key: 'windowOrder' };
    case 'days':
      return { field: 'days', key: 'daysRequired' };
    case 'roles':
      return { field: 'roles', key: 'rolesRequired' };
    case 'channel_id':
      return { field: 'channel', key: 'channelRequired' };
    case 'message_text':
      return { field: 'message', key: 'messageRequired' };
    case 'template_id':
      return { field: 'template', key: 'templateRequired' };
    case 'template_params':
      return { field: 'templateParams', key: 'templateParamsIncomplete' };
    default:
      return null;
  }
}
