/**
 * Customer withdrawals and the daily follow-up (migration 429): the pure
 * part. Which questions the agents put to whom, how a model's questions
 * are read back, and the WhatsApp wording. No I/O here.
 *
 * The lists below restate 429's CHECKs (pinned by questions.test.ts):
 * change one, change both.
 */

export const WITHDRAWAL_STATES = [
  'interview',
  'feedback',
  'awaiting_leader',
  'approved',
  'rejected',
  'submitted',
  'applied',
  'cancelled',
] as const;
export type WithdrawalState = (typeof WITHDRAWAL_STATES)[number];

export const QUESTION_PURPOSES = [
  'withdrawal_interview',
  'withdrawal_feedback',
  'daily_followup',
  'no_contact',
  'abroad_return',
  // 454: the coordinator's reminders.
  'not_submitted',
  'bank_feedback',
] as const;
export type QuestionPurpose = (typeof QUESTION_PURPOSES)[number];

export const ASKED_ROLES = ['coordinator', 'agent', 'team_lead'] as const;
export type AskedRole = (typeof ASKED_ROLES)[number];

export const REFUSAL_CODES = [
  'CASE_NOT_FOUND',
  'NOT_ALLOWED',
  'CASE_CLOSED',
  'REASON_LENGTH',
  'ALREADY_OPEN',
  'QUESTION_NOT_FOUND',
  'ALREADY_ANSWERED',
  'ANSWER_LENGTH',
  'REQUEST_MOVED_ON',
  'REQUEST_NOT_FOUND',
  'SAME_PERSON',
  'OWN_CASE',
  'NOT_READY',
  'INVALID',
  'NOTE_REQUIRED',
  'NOT_APPROVED',
  'NOT_CANCELLABLE',
  'CHECK_NOT_FOUND',
  'RETURN_DATE_INVALID',
  'NOTHING_TO_VERIFY',
  'NO_QUESTIONS',
  'CHANNEL_NOT_USABLE',
  'DIGEST_NOT_MEMBER',
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

export const REFUSAL_TEXT: Record<RefusalCode, string> = {
  CASE_NOT_FOUND: 'Case not found',
  NOT_ALLOWED: "You can't do this on this case",
  CASE_CLOSED: 'The case is already closed',
  REASON_LENGTH: 'The reason must be 10 to 1000 characters',
  ALREADY_OPEN: 'A withdrawal request is already open for this case',
  QUESTION_NOT_FOUND: 'Question not found',
  ALREADY_ANSWERED: 'This question is already answered',
  ANSWER_LENGTH: 'The answer must be 2 to 2000 characters',
  REQUEST_MOVED_ON: 'The request has moved on; reload',
  REQUEST_NOT_FOUND: 'Withdrawal request not found',
  SAME_PERSON: 'The person who asked for the withdrawal cannot decide it',
  OWN_CASE: "The case's own RO or coordinator cannot decide its withdrawal",
  NOT_READY: 'Questions are still open',
  INVALID: 'Invalid request',
  NOTE_REQUIRED: 'A note of at least 10 characters is needed',
  NOT_APPROVED: 'Only an approved request can be submitted',
  NOT_CANCELLABLE: 'This request can no longer be cancelled',
  CHECK_NOT_FOUND: 'Follow-up check not found',
  RETURN_DATE_INVALID: 'The return date must be today or within a year',
  NOTHING_TO_VERIFY: 'There is no call to verify on this check',
  NO_QUESTIONS: 'No questions were written',
  CHANNEL_NOT_USABLE:
    "Choose one of this workspace's company numbers on a linked device (not a personal number and not a Meta number)",
  DIGEST_NOT_MEMBER: 'The digest person is not a member of this workspace',
};

export const NOT_FOUND_CODES: readonly RefusalCode[] = [
  'CASE_NOT_FOUND',
  'QUESTION_NOT_FOUND',
  'REQUEST_NOT_FOUND',
  'CHECK_NOT_FOUND',
];

export function isRefusalCode(code: unknown): code is RefusalCode {
  return (
    typeof code === 'string' &&
    (REFUSAL_CODES as readonly string[]).includes(code)
  );
}

export interface AskedQuestion {
  role: AskedRole;
  user: string;
  question: string;
  purpose?: QuestionPurpose;
}

export const MAX_MODEL_QUESTIONS = 3;
export const QUESTION_MAX = 300;

/** The interview questions when the model is off, refused or unusable. */
export function fallbackCoordinatorQuestions(): string[] {
  return [
    'What exactly did the customer say about withdrawing, and on which date?',
    'What did you offer to keep the application (help with documents, another bank, fees explained)?',
    'Is the customer in the UAE now? If not, when is the customer expected back?',
  ];
}

export function feedbackQuestions(args: {
  agentId: string;
  leaderId: string | null;
}): AskedQuestion[] {
  const out: AskedQuestion[] = [
    {
      role: 'agent',
      user: args.agentId,
      question:
        'List every call and WhatsApp you made to this customer since submission, with dates. Why did the customer withdraw?',
    },
    {
      role: 'agent',
      user: args.agentId,
      question:
        'Can this case still be saved? If yes, what will you do and by when?',
    },
  ];
  if (args.leaderId)
    out.push(
      {
        role: 'team_lead',
        user: args.leaderId,
        question:
          'Have you spoken to the customer or reviewed the RO’s calls on this case? What did you find?',
      },
      {
        role: 'team_lead',
        user: args.leaderId,
        question:
          'Should this case be withdrawn or saved? What can the team still do?',
      }
    );
  return out;
}

export const INTERVIEW_SYSTEM_PROMPT = [
  'You audit a request to withdraw a bank application for a customer of a UAE financial broker.',
  'You are given the coordinator’s stated reason and the recent WhatsApp chat between the coordinator and the customer.',
  'Write at most three short, specific questions for the coordinator that test whether the withdrawal is justified and whether the case could be saved.',
  'Ask about anything in the chat that contradicts the reason, about the follow-up done, and whether the customer is in the UAE.',
  'Answer ONLY with JSON: {"questions": ["...", "..."]}. No other text.',
].join(' ');

/** The user turn for the interview model: reason plus the (already redacted) chat. */
export function interviewPrompt(
  reason: string,
  chat: ReadonlyArray<{ sender: string; body: string; sentAt: string }>
): string {
  const lines = chat.map(
    (m) => `[${m.sentAt.slice(0, 16)}] ${m.sender}: ${m.body}`
  );
  return `Reason given by the coordinator: ${reason}\n\nChat (oldest first):\n${lines.length ? lines.join('\n') : '(no chat found)'}`;
}

/**
 * The model's questions, or null when the answer is unusable: JSON with a
 * `questions` array of 1-3 strings of 5..QUESTION_MAX characters. Extra
 * questions are dropped; a too-long one is refused rather than cut.
 */
export function parseModelQuestions(raw: string): string[] | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  const qs = (parsed as { questions?: unknown })?.questions;
  if (!Array.isArray(qs)) return null;
  const out: string[] = [];
  for (const q of qs) {
    if (typeof q !== 'string') return null;
    const t = q.replace(/\s+/g, ' ').trim();
    if (t.length < 5 || t.length > QUESTION_MAX) return null;
    out.push(t);
    if (out.length === MAX_MODEL_QUESTIONS) break;
  }
  return out.length ? out : null;
}

export type ContactKind = 'call' | 'chat' | 'none';

export interface DueCase {
  caseId: string;
  agentId: string;
  leaderId: string | null;
  submissionRef: string | null;
  bankCode: string | null;
  idleDays: number;
  returningToday: boolean;
}

/** The day's questions for one stale case. */
export function dailyQuestions(
  c: DueCase,
  contact: { kind: ContactKind; at: string | null }
): AskedQuestion[] {
  const ref = caseLabel(c);
  const out: AskedQuestion[] = [];
  if (c.returningToday) {
    const q = `The customer of ${ref} was expected back in the UAE today. Have you reached them? What is the next step and its date?`;
    out.push({
      purpose: 'abroad_return',
      role: 'agent',
      user: c.agentId,
      question: q,
    });
    if (c.leaderId)
      out.push({
        purpose: 'abroad_return',
        role: 'team_lead',
        user: c.leaderId,
        question: q,
      });
    return out;
  }
  const steps = `${ref} has not moved for ${c.idleDays} days. What steps have you taken to close it, and what is the next step and its date? If the customer is not in the UAE, give the expected return date.`;
  out.push({
    purpose: 'daily_followup',
    role: 'agent',
    user: c.agentId,
    question: steps,
  });
  if (c.leaderId)
    out.push({
      purpose: 'daily_followup',
      role: 'team_lead',
      user: c.leaderId,
      question:
        contact.kind === 'call'
          ? `${ref} has not moved for ${c.idleDays} days. A call to the customer was recorded${contact.at ? ` on ${contact.at.slice(0, 10)}` : ''}: listen to the recording and verify it in the CRM. What have you and the RO done to close the case?`
          : `${ref} has not moved for ${c.idleDays} days. What have you and the RO done to close it, and what is the next step?`,
    });
  if (contact.kind === 'none')
    out.push({
      purpose: 'no_contact',
      role: 'agent',
      user: c.agentId,
      question: `No call or WhatsApp to the customer of ${ref} is recorded in the CRM for the last ${c.idleDays} days. Why has the customer not been contacted?`,
    });
  return out;
}

/**
 * The coordinator's reminders (migration 454). Read from the status
 * Compass last sent for the submission, as a key (151's case_status_key:
 * upper case, `_` read as a space, blanks collapsed). The defaults restate
 * 454's column defaults (questions.test.ts reads the migration).
 */
export type ReminderKind = 'not_submitted' | 'bank_feedback';
/** Bhoopal (2026-12-15): only Compass's "To Submit" step. */
export const DEFAULT_SUBMIT_STATUSES: readonly string[] = ['TO SUBMIT'];
export const DEFAULT_BANK_STATUSES: readonly string[] = [
  'BANK FULFILLMENT',
  'BANK FULFILMENT',
];
export const BANK_EVERY_DAYS_DEFAULT = 3;
/** 454's bounds: 1-30 statuses per list, each 1-64 characters; 1-30 days. */
export const REMINDER_LIMITS = {
  statusesMax: 30,
  statusMax: 64,
  everyDaysMax: 30,
} as const;

/** 151's case_status_key, for display and for checking a list before saving. */
export function statusKey(s: string): string {
  return s.toUpperCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface ReminderCase {
  caseId: string;
  kind: ReminderKind;
  coordinatorId: string | null;
  submissionRef: string | null;
  bankCode: string | null;
  submissionStatus: string | null;
  /** Days since the status arrived. */
  days: number;
}

function sinceText(days: number): string {
  if (days <= 0) return 'since today';
  return days === 1 ? 'for 1 day' : `for ${days} days`;
}

/** The coordinator's question for one reminder case; none without a coordinator. */
export function reminderQuestions(c: ReminderCase): AskedQuestion[] {
  if (!c.coordinatorId) return [];
  const ref = caseLabel(c);
  const status = `status${c.submissionStatus ? ` "${c.submissionStatus}"` : ''}, ${sinceText(c.days)}`;
  const question =
    c.kind === 'not_submitted'
      ? `${ref} is not submitted to the bank yet (${status}). Why is it not submitted, what is missing, and when will you submit it?`
      : `${ref} is in bank fulfilment (${status}). Have you discussed it with the bank since your last update? What is the bank's feedback, and what is the next step?`;
  return [
    {
      purpose: c.kind,
      role: 'coordinator',
      user: c.coordinatorId,
      question,
    },
  ];
}

export function caseLabel(c: {
  submissionRef: string | null;
  bankCode: string | null;
}): string {
  const ref = c.submissionRef ? `case ${c.submissionRef}` : 'a case';
  return c.bankCode ? `${ref} (${c.bankCode})` : ref;
}

const PURPOSE_WORDS: Record<QuestionPurpose, string> = {
  withdrawal_interview: 'withdrawal request',
  withdrawal_feedback: 'withdrawal request',
  daily_followup: 'daily follow-up',
  no_contact: 'no contact with the customer',
  abroad_return: 'customer due back',
  not_submitted: 'not submitted yet',
  bank_feedback: 'bank feedback',
};

/** One line of the person's WhatsApp: the case and what the question is about. */
export function questionLabel(
  submissionRef: string | null,
  purpose: string
): string {
  const words = PURPOSE_WORDS[purpose as QuestionPurpose] ?? 'question';
  return `${caseLabel({ submissionRef, bankCode: null })}: ${words}`;
}

export const QUESTION_LIST_MAX = 10;

/**
 * One WhatsApp per person per run: the cases their new questions are on
 * (labels only, never the question or customer text), at most
 * QUESTION_LIST_MAX lines, pointing to the Case questions screen.
 */
export function questionsMessage(args: {
  firstName: string;
  labels: readonly string[];
  link: string;
}): string {
  const hi = args.firstName ? `Hi ${args.firstName}, ` : '';
  const n = args.labels.length;
  const head =
    n === 1
      ? 'a question waits for you in the Taamul CRM:'
      : `${n} questions wait for you in the Taamul CRM:`;
  const shown = args.labels.slice(0, QUESTION_LIST_MAX).map((l) => `- ${l}`);
  const more =
    n > QUESTION_LIST_MAX ? `\n...and ${n - QUESTION_LIST_MAX} more` : '';
  return `${hi}${head}\n${shown.join('\n')}${more}\n\nAnswer them on the Case questions screen: ${args.link}`;
}

export interface DigestRow {
  label: string;
  idleDays: number;
  contact: ContactKind;
  returningToday: boolean;
}

export interface ReminderDigestRow {
  label: string;
  kind: ReminderKind;
  days: number;
  /** False when the case names no coordinator: nobody was asked. */
  asked: boolean;
}

function reminderLines(rows: readonly ReminderDigestRow[]): string {
  if (rows.length === 0) return '';
  const waiting = rows.filter((r) => r.kind === 'not_submitted');
  const bank = rows.filter((r) => r.kind === 'bank_feedback');
  const line = (r: ReminderDigestRow) =>
    `- ${r.label}: ${r.days} days${r.asked ? '' : ', no coordinator named'}`;
  const part = (title: string, list: readonly ReminderDigestRow[]) => {
    if (list.length === 0) return '';
    const more =
      list.length > 25 ? `\n...and ${list.length - 25} more in the CRM` : '';
    return `\n\n${title} (${list.length}):\n${list.slice(0, 25).map(line).join('\n')}${more}`;
  };
  return (
    part('Not submitted yet, coordinator asked why', waiting) +
    part('In bank fulfilment, coordinator asked for the bank feedback', bank)
  );
}

/** The 9 o'clock digest for the workspace's digest person. */
export function digestMessage(
  day: string,
  rows: readonly DigestRow[],
  reminders: readonly ReminderDigestRow[] = []
): string {
  const extra = reminderLines(reminders);
  if (rows.length === 0)
    return `Taamul CRM follow-up ${day}: no open case has been idle for the limit.${extra || ' Nothing to chase today.'}`;
  const none = rows.filter((r) => r.contact === 'none').length;
  const shown = rows.slice(0, 25).map((r) => {
    const tag = r.returningToday
      ? 'customer due back today'
      : r.contact === 'none'
        ? 'no contact'
        : r.contact;
    return `- ${r.label}: ${r.idleDays} days idle, ${tag}`;
  });
  const more =
    rows.length > 25 ? `\n...and ${rows.length - 25} more in the CRM` : '';
  return `Taamul CRM follow-up ${day}: ${rows.length} stalled case(s), ${none} with no contact in the window.\n${shown.join('\n')}${more}${extra}`;
}
