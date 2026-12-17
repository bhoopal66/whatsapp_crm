/**
 * The WhatsApp summary of cases that stay in To submit (438, 442): an
 * admin's wording or the built-in one, with the list of cases where it
 * says {cases}. Each case names its chat and links to it. Pure, and in
 * English like every staff alert.
 */
import { parseCaseRef, workspaceMark } from '@/lib/cases/ref-number';

import {
  byBank,
  waited,
  type ToSubmitCase,
  type ToSubmitStep,
} from './to-submit';

/** A case as `staff_alert_to_submit_claim` hands it out (442). */
export interface ToSubmitSummaryCase extends ToSubmitCase {
  id: string;
  /** `SUB-26-00482`; null for a case without a number. */
  ref: string | null;
  /** Who the chat is with, when that is not the company's name. */
  contact: string | null;
  /** Where the link leads this person (lib/cases/chat-link.ts agrees). */
  open: 'group' | 'chat' | 'case';
}

/** What an admin may put in the text; {cases} is required. */
export const TO_SUBMIT_PLACEHOLDERS = [
  'first_name',
  'name',
  'count',
  'limit',
  'cases',
  'link',
] as const;
export type ToSubmitPlaceholder = (typeof TO_SUBMIT_PLACEHOLDERS)[number];

/** 442's CHECK. */
export const TO_SUBMIT_TEXT_MAX = 2_000;

const builtIn = (whose: string) =>
  [
    '*Cases waiting in To submit*',
    `Hi {first_name}, still in To submit after more than {limit}: {count}${whose}.`,
    '',
    '{cases}',
    '',
    'All cases: {link}',
  ].join('\n');

/** The wording until an admin writes their own. */
export const TO_SUBMIT_TEXT: Record<ToSubmitStep, string> = {
  to_submit_coordinators: builtIn(' with your banks'),
  to_submit_people: builtIn(''),
};

export type ToSubmitTextProblem =
  | { problem: 'too_long' }
  | { problem: 'no_cases' }
  | { problem: 'unknown'; placeholder: string };

/** Why a text cannot be saved, or null. A blank one means the built-in. */
export function toSubmitTextProblem(text: string): ToSubmitTextProblem | null {
  return wordingProblem(text, {
    max: TO_SUBMIT_TEXT_MAX,
    placeholders: TO_SUBMIT_PLACEHOLDERS,
  });
}

/** The same for any words; {cases} is required where it is a placeholder. */
export function wordingProblem(
  text: string,
  rule: { max: number; placeholders: readonly string[] }
): ToSubmitTextProblem | null {
  const own = text.trim();
  if (!own) return null;
  if (own.length > rule.max) return { problem: 'too_long' };
  if (rule.placeholders.includes('cases') && !own.includes('{cases}'))
    return { problem: 'no_cases' };
  for (const [, key] of own.matchAll(/\{([a-z_]+)\}/gi)) {
    if (!rule.placeholders.includes(key))
      return { problem: 'unknown', placeholder: key };
  }
  return null;
}

/**
 * `{key}` in words, filled in. In one pass, so a name that holds
 * "{link}" is not filled in again; a key without a value stays.
 */
export function fillWords(
  words: string,
  values: Readonly<Record<string, string>>
): string {
  return words.replace(/\{([a-z_]+)\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? values[key] : match
  );
}

/** Two made-up cases for the settings page's preview. */
export function toSubmitSample(now: Date): ToSubmitSummaryCase[] {
  const days = (n: number) =>
    new Date(now.getTime() - n * 86_400_000).toISOString();
  return [
    {
      id: '1',
      ref: 'SUB-26-00123',
      company: 'Sample Trading LLC',
      contact: 'Ahmed',
      bank: 'Sample Bank',
      since: days(5),
      open: 'chat',
    },
    {
      id: '2',
      ref: 'SUB-26-00124',
      company: 'Example Services FZE',
      contact: null,
      bank: 'Sample Bank',
      since: days(4),
      open: 'group',
    },
  ];
}

export const plural = (n: number, one: string) =>
  `${n} ${one}${n === 1 ? '' : 's'}`;
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 60);

/** The short address of a case's chat: /go/26-482-96ced2 (app/go/[ref]). */
export function caseChatUrl(
  appUrl: string,
  accountId: string,
  c: Pick<ToSubmitSummaryCase, 'id' | 'ref'>
): string {
  const ref = parseCaseRef(c.ref);
  return `${appUrl}/go/${ref ? `${ref.year}-${ref.seq}-${workspaceMark(accountId)}` : c.id}`;
}

function chatLabel(c: ToSubmitSummaryCase): string {
  const contact = oneLine(c.contact ?? '');
  switch (c.open) {
    case 'group':
      return 'Group chat';
    case 'chat':
      return contact ? `Chat with ${contact}` : 'Chat';
    case 'case':
      return 'Case';
  }
}

/** One WhatsApp message; the app's other texts stay under 4,096 too. */
const PART_MAX = 3_900;

export interface ToSubmitPart {
  text: string;
  /** The cases this message names. */
  cases: ToSubmitSummaryCase[];
}

/** The summary, in as many messages as its list needs. */
export function toSubmitMessages(args: {
  accountId: string;
  step: ToSubmitStep;
  /** Hours for a coordinator, days for a chosen person. */
  over: number;
  fullName: string | null;
  cases: readonly ToSubmitSummaryCase[];
  now: Date;
  /** The app's address, '' when it has none configured: no links. */
  appUrl: string;
  /** The admin's wording; null or blank: the built-in one. */
  text: string | null;
}): ToSubmitPart[] {
  const name = (args.fullName ?? '').trim();
  const values: Record<Exclude<ToSubmitPlaceholder, 'cases'>, string> = {
    first_name: name.split(/\s+/)[0],
    name,
    count: plural(args.cases.length, 'case'),
    limit: plural(
      args.over,
      args.step === 'to_submit_coordinators' ? 'hour' : 'day'
    ),
    link: args.appUrl && `${args.appUrl}/cases`,
  };
  return caseListMessages({
    ...args,
    words: args.text?.trim() || TO_SUBMIT_TEXT[args.step],
    values,
  });
}

/**
 * Words with a list of cases in them, in as many messages as the list
 * needs: what stands before {cases} opens the first one, what stands after
 * it closes the last. Also the reminder of approved cases that are not
 * funded (451).
 */
export function caseListMessages(args: {
  accountId: string;
  words: string;
  /** What each placeholder but {cases} says. */
  values: Readonly<Record<string, string>>;
  cases: readonly ToSubmitSummaryCase[];
  now: Date;
  /** The app's address, '' when it has none configured: no links. */
  appUrl: string;
}): ToSubmitPart[] {
  const filled = (s: string) =>
    fillWords(s, { ...args.values, cases: '' })
      // Nobody's name: "Hi , " reads "Hi, ".
      .replace(/ +,/g, ',');
  const wording = args.words
    .split('\n')
    // Without an address there is nothing to link to.
    .filter((line) => args.appUrl || !line.includes('{link}'))
    .join('\n');
  const at = wording.indexOf('{cases}');
  const before = filled(at < 0 ? wording : wording.slice(0, at));
  const after = at < 0 ? '' : filled(wording.slice(at + '{cases}'.length));

  const parts: Array<{ list: string; cases: ToSubmitSummaryCase[] }> = [
    { list: '', cases: [] },
  ];
  for (const { bank, cases } of byBank(args.cases)) {
    const title = `*${bank || 'No bank'}*`;
    let head = `${title} (${cases.length})\n`;
    for (const c of cases) {
      const w = waited(c.since, args.now);
      const lines =
        `• ${oneLine(c.company)}: ${plural(w.n, w.unit.slice(0, -1))}` +
        (args.appUrl
          ? `\n${chatLabel(c)}: ${caseChatUrl(args.appUrl, args.accountId, c)}`
          : '');
      let part = parts[parts.length - 1];
      const room =
        PART_MAX - (parts.length === 1 ? before.length : 0) - after.length;
      if (
        part.cases.length > 0 &&
        part.list.length + head.length + lines.length + 2 > room
      ) {
        part = { list: '', cases: [] };
        parts.push(part);
        // A bank's list that goes on in the next message says whose it is.
        head ||= `${title}\n`;
      }
      part.list += `${part.list ? (head ? '\n\n' : '\n') : ''}${head}${lines}`;
      part.cases.push(c);
      head = '';
    }
  }

  return parts.map((p, i) => ({
    cases: p.cases,
    text: [
      i === 0 ? before : `(${i + 1}/${parts.length})\n`,
      p.list,
      i === parts.length - 1 ? after : '',
    ]
      .join('')
      .trim(),
  }));
}

/**
 * What the log keeps of a summary that went out: how many cases per bank
 * and from which number. No customer's name, so erasing a customer has
 * nothing to find here.
 */
export function toSubmitLogText(
  sent: readonly ToSubmitCase[],
  number: string,
  /** Cases of a later message that failed or got an unclear answer. */
  missed = 0
): string {
  const banks = byBank(sent).map(
    (b) => `${b.bank || 'No bank'} ${b.cases.length}`
  );
  return (
    `Summary of ${plural(sent.length, 'case')}: ${banks.join(', ')}. Sent from ${number}.` +
    (missed ? ` ${plural(missed, 'more case')} may not have arrived.` : '')
  ).slice(0, 4096);
}
