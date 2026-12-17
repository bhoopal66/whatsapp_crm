/**
 * What goes out about a case the bank has approved and that is not funded
 * yet (migration 451): the reminder to the person responsible, with the
 * list of their cases, and the message to the customer. An admin's words
 * or the built-in ones. Pure, and in English like every staff alert.
 */
import { csatFirstName } from '@/lib/cases/csat';
import { extractVariableKeys } from '@/lib/whatsapp/template-validators';

import {
  isStaffAlertTemplateUsable,
  type StaffAlertTemplateFields,
} from './template-check';
import {
  caseListMessages,
  fillWords,
  plural,
  wordingProblem,
  type ToSubmitPart,
  type ToSubmitSummaryCase,
  type ToSubmitTextProblem,
} from './to-submit-message';

// ---------- The person responsible ----------

/** What an admin may put in the staff text; {cases} is required. */
export const UNFUNDED_STAFF_PLACEHOLDERS = [
  'first_name',
  'name',
  'count',
  'cases',
  'link',
] as const;

/** 451's CHECK. */
export const UNFUNDED_STAFF_TEXT_MAX = 2_000;

export const UNFUNDED_STAFF_TEXT = [
  '*Approved, not funded yet*',
  'Hi {first_name}, approved by the bank but not funded yet: {count}. Please follow up with the customer.',
  '',
  '{cases}',
  '',
  'Is one already funded? Open the case and press "Stop reminders".',
].join('\n');

export const unfundedStaffTextProblem = (
  text: string
): ToSubmitTextProblem | null =>
  wordingProblem(text, {
    max: UNFUNDED_STAFF_TEXT_MAX,
    placeholders: UNFUNDED_STAFF_PLACEHOLDERS,
  });

/** The reminder, in as many messages as its list needs. */
export function unfundedStaffMessages(args: {
  accountId: string;
  fullName: string | null;
  cases: readonly ToSubmitSummaryCase[];
  now: Date;
  /** The app's address, '' when it has none configured: no links. */
  appUrl: string;
  /** The admin's words; null or blank: the built-in ones. */
  text: string | null;
}): ToSubmitPart[] {
  const name = (args.fullName ?? '').trim();
  const values: Record<
    Exclude<(typeof UNFUNDED_STAFF_PLACEHOLDERS)[number], 'cases'>,
    string
  > = {
    first_name: name.split(/\s+/)[0],
    name,
    count: plural(args.cases.length, 'case'),
    link: args.appUrl && `${args.appUrl}/cases?stage=Approved`,
  };
  return caseListMessages({
    ...args,
    words: args.text?.trim() || UNFUNDED_STAFF_TEXT,
    values,
  });
}

// ---------- The customer ----------

/** What an admin may put in the customer's text; none is required. */
export const UNFUNDED_CUSTOMER_PLACEHOLDERS = [
  'first_name',
  'company',
  'bank',
  'product',
] as const;

/** 451's CHECK. */
export const UNFUNDED_CUSTOMER_TEXT_MAX = 1_000;

export const UNFUNDED_CUSTOMER_TEXT = [
  'Hi {first_name}, your *{bank}* {product} is approved ✅',
  '',
  'One step is left: the account is not funded yet. Please make the first deposit to start using it.',
  '',
  'Already done? Just tell us here. If you need any help, reply to this message.',
  '_Taamul Credit team_',
].join('\n');

export const unfundedCustomerTextProblem = (
  text: string
): ToSubmitTextProblem | null =>
  wordingProblem(text, {
    max: UNFUNDED_CUSTOMER_TEXT_MAX,
    placeholders: UNFUNDED_CUSTOMER_PLACEHOLDERS,
  });

/** What `case_funding_claim` says about the customer and the case. */
export interface UnfundedCustomerFacts {
  contact_name: string | null;
  company: string | null;
  bank: string | null;
  product: string | null;
}

const oneLine = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();

function customerValues(facts: UnfundedCustomerFacts) {
  const company = oneLine(facts.company);
  const contact = oneLine(facts.contact_name);
  return {
    // A contact saved under the company's name has no first name.
    first_name: csatFirstName(
      contact.toLowerCase() === company.toLowerCase() ? null : contact,
      'en'
    ),
    company,
    bank: oneLine(facts.bank),
    product: oneLine(facts.product).toLowerCase() || 'bank account',
  };
}

/** The message to the customer. */
export function unfundedCustomerText(
  facts: UnfundedCustomerFacts,
  /** The admin's words; null or blank: the built-in ones. */
  text: string | null
): string {
  const values = customerValues(facts);
  const filled = fillWords(text?.trim() || UNFUNDED_CUSTOMER_TEXT, values);
  // A case without a bank: "your ** bank account" reads "your bank account".
  return values.bank
    ? filled
    : filled.replace(/\*[ \t]*\*/g, '').replace(/[ \t]{2,}/g, ' ');
}

/** The Meta template's {{1}} and {{2}}: the first name, bank and product. */
export function unfundedTemplateParams(
  facts: UnfundedCustomerFacts
): [string, string] {
  const { first_name, bank, product } = customerValues(facts);
  return [first_name, [bank, product].filter(Boolean).join(' ')];
}

/** Whether a Meta template can carry the message: those two and no more. */
export function isUnfundedTemplateUsable(t: StaffAlertTemplateFields): boolean {
  return (
    isStaffAlertTemplateUsable(t) &&
    [...new Set(extractVariableKeys(t.body_text ?? ''))].sort().join() === '1,2'
  );
}
