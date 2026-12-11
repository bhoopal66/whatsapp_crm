/**
 * Staff alerts (415): the values a message carries and the text they make.
 * Pure.
 */
import {
  STAFF_ALERT_PLACEHOLDERS,
  type StaffAlertPlaceholder,
  type StaffAlertVars,
} from './types';

function hhmm(t: string): string {
  return t.slice(0, 5);
}

function ddmmyyyy(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : date;
}

export function staffAlertVars(args: {
  fullName: string;
  observed: number;
  rule: {
    name: string;
    min_count: number;
    check_time: string;
    count_from: string;
  };
  localDate: string;
}): StaffAlertVars {
  const name = args.fullName.trim();
  return {
    name,
    first_name: name.split(/\s+/)[0] ?? '',
    count: String(args.observed),
    minimum: String(args.rule.min_count),
    time: hhmm(args.rule.check_time),
    since: hhmm(args.rule.count_from),
    date: ddmmyyyy(args.localDate),
    rule: args.rule.name,
  };
}

function isPlaceholder(key: string): key is StaffAlertPlaceholder {
  return (STAFF_ALERT_PLACEHOLDERS as readonly string[]).includes(key);
}

/**
 * `{key}` for the known keys, in one pass: a value that itself holds
 * `{name}` is not substituted again. An unknown `{x}` stays as written.
 */
export function renderStaffAlertText(
  text: string,
  vars: StaffAlertVars
): string {
  return text.replace(/\{([a-z_]+)\}/g, (match, key: string) =>
    isPlaceholder(key) ? vars[key] : match
  );
}

/**
 * A Meta template's `{{1}}`, `{{2}}` … values, in the rule's order. Meta
 * refuses a blank parameter, so a blank value (a person with no name)
 * goes as '-': otherwise that person would never be warned.
 */
export function templateBodyParams(
  params: readonly StaffAlertPlaceholder[],
  vars: StaffAlertVars
): string[] {
  return params.map((key) => (vars[key].trim() === '' ? '-' : vars[key]));
}
