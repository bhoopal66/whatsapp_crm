/**
 * What the case Assistant may tell the model about a case: the facts a
 * coordinator works from, and nothing that names or reaches a person.
 *
 * In:  stage and how long it has been there, the bank and product, the
 *      priority, due date and opening date, whether it is still a lead,
 *      the stage history (dates only), the running SLA timers, and the
 *      document checklist (labels and statuses), plus the stages it may
 *      move to next.
 * Out: the customer's name and number, the amount, internal notes, the
 *      WhatsApp chat (its opening is audited for supervisors), people's
 *      names and every database id.
 *
 * Pure, so what leaves for the model is tested without a provider.
 */
import { allowedNextStages, isFinalStage } from '@/lib/cases/case-page';

const DAY = 86_400_000;

export interface CaseFactsInput {
  case: {
    stage: string;
    isLead: boolean;
    groupId: string | null;
    bankName: string | null;
    bankCode: string | null;
    product: string | null;
    priority: string;
    dueAt: Date | null;
    openedAt: Date;
    closedAt: Date | null;
  };
  /** The stages configured for the case's bank, in order. */
  stages: readonly string[];
  history: readonly {
    fromStage: string | null;
    toStage: string;
    changedAt: Date;
  }[];
  timers: readonly {
    timer: string;
    state: string | null;
    dueAt: Date | null;
    stoppedAt: Date | null;
  }[];
  documents: readonly { label: string; status: string | null }[];
  now: Date;
}

export interface CaseFacts {
  stage: string;
  daysInStage: number;
  isLead: boolean;
  closed: boolean;
  bank: string | null;
  product: string | null;
  priority: string;
  dueOn: string | null;
  openedOn: string;
  /** Oldest first: "Interested → Submitted on 2026-11-20". */
  history: string[];
  /** Running timers only: "customer_reply: overdue, due 2026-11-28". */
  timers: string[];
  documents: { label: string; status: string }[];
  /** Stages the Assistant may propose: allowed next, never final. */
  nextStages: string[];
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** One line of prompt text: no line breaks, no angle brackets, clipped. */
export function factText(raw: string, max = 80): string {
  return raw
    .replace(/[<>]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function buildCaseFacts(input: CaseFactsInput): CaseFacts {
  const c = input.case;
  const moves = [...input.history].sort(
    (a, b) => a.changedAt.getTime() - b.changedAt.getTime()
  );
  // When it entered the stage it is in: its last move there, else opening.
  const lastIn = [...moves].reverse().find((m) => m.toStage === c.stage);
  const since = lastIn?.changedAt ?? c.openedAt;
  const closed = c.closedAt !== null;
  return {
    stage: factText(c.stage),
    daysInStage: Math.max(
      0,
      Math.floor((input.now.getTime() - since.getTime()) / DAY)
    ),
    isLead: c.isLead,
    closed,
    bank:
      c.bankName || c.bankCode
        ? factText(c.bankName ?? c.bankCode ?? '')
        : null,
    product: c.product ? factText(c.product) : null,
    priority: factText(c.priority, 20),
    dueOn: c.dueAt ? day(c.dueAt) : null,
    openedOn: day(c.openedAt),
    history: moves
      .slice(-12)
      .map((m) =>
        m.fromStage
          ? `${factText(m.fromStage)} → ${factText(m.toStage)} on ${day(m.changedAt)}`
          : `Opened at ${factText(m.toStage)} on ${day(m.changedAt)}`
      ),
    timers: input.timers
      .filter((t) => t.stoppedAt === null)
      .map((t) =>
        [
          `${factText(t.timer, 40)}: ${factText(t.state ?? 'running', 20)}`,
          t.dueAt ? `due ${day(t.dueAt)}` : null,
        ]
          .filter(Boolean)
          .join(', ')
      ),
    documents: input.documents.slice(0, 30).map((d) => ({
      label: factText(d.label, 60),
      status: d.status ?? 'not requested',
    })),
    nextStages: closed
      ? []
      : allowedNextStages(
          { stage: c.stage, groupId: c.groupId },
          input.stages
        ).filter((s) => !isFinalStage(s)),
  };
}

/** The facts as the prompt's <case> block. */
export function caseFactsBlock(f: CaseFacts): string {
  const lines = [
    `Stage: ${f.stage} (for ${f.daysInStage} day${f.daysInStage === 1 ? '' : 's'})`,
    f.closed ? 'The case is closed.' : null,
    f.isLead
      ? 'It is still a lead: nothing has been submitted to the bank yet.'
      : 'It has been submitted to the bank.',
    f.bank ? `Bank: ${f.bank}` : 'Bank: not set',
    f.product ? `Product: ${f.product}` : 'Product: not set',
    `Priority: ${f.priority}`,
    f.dueOn ? `Due: ${f.dueOn}` : null,
    `Opened: ${f.openedOn}`,
    f.history.length
      ? `Stage history, oldest first:\n${f.history.map((h) => `- ${h}`).join('\n')}`
      : null,
    f.timers.length
      ? `Running SLA timers:\n${f.timers.map((t) => `- ${t}`).join('\n')}`
      : 'No SLA timer is running.',
    f.documents.length
      ? `Document checklist:\n${f.documents.map((d) => `- ${d.label}: ${d.status}`).join('\n')}`
      : 'No document checklist is set up for this bank and product.',
  ];
  return `<case>\n${lines.filter(Boolean).join('\n')}\n</case>`;
}
