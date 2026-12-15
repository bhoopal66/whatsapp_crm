/**
 * The `sla_risk` agent (phase 2), planning only: for each running SLA
 * timer with time left, but less than `SLA_RISK_SHARE` of its budget
 * (due_at - started_at), one internal case task "Act before the SLA is
 * missed: <timer>", due when the timer is. Once per timer per breach
 * window: the window is the timer's start, and its due time is in the
 * task's arguments, so a reset timer is a new window and a new action.
 * Skipped when the case already has an unfinished task of that title;
 * the shared rules (`screenCandidates`) do the rest. Agents never write
 * timers (triggers do). docs/agents/agent-work.md.
 */
import { CASE_TASK_TITLE_MAX } from '@/lib/case-assist/tools';
import type { SlaTimer } from '@/lib/cases/sla';

import { REASON_MAX } from '../stored';

import { SLA_RISK_SHARE } from './keys';
import {
  clip,
  screenCandidates,
  type Candidate,
  type ScreenInput,
} from './plan';

/** 124's case_sla_timers_timer_check, in words. */
export const SLA_TIMER_LABELS: Record<SlaTimer, string> = {
  customer_reply: 'customer reply',
  bank_response: 'bank response',
  document_chase: 'document chase',
};

export interface SlaTimerRow {
  case_id: string;
  timer: string;
  started_at: string;
  due_at: string;
}

export interface SlaRiskInput extends Omit<ScreenInput, 'agent'> {
  timers: readonly SlaTimerRow[];
  /** Unfinished case tasks (open, blocked). */
  openTasks: readonly { case_id: string; title: string }[];
  now: Date;
}

export function slaRiskTitle(timerLabel: string): string {
  return clip(
    `Act before the SLA is missed: ${timerLabel}`,
    CASE_TASK_TITLE_MAX
  );
}

/** When it is due is in the task itself, which the screen says as a time. */
export function slaRiskReason(timerLabel: string): string {
  return clip(
    `The ${timerLabel} SLA timer has less than ${Math.round(SLA_RISK_SHARE * 100)}% of its time left.`,
    REASON_MAX
  );
}

/** Time left, but under SLA_RISK_SHARE of the budget? */
export function atRisk(t: SlaTimerRow, now: Date): boolean {
  const start = Date.parse(t.started_at);
  const due = Date.parse(t.due_at);
  const at = now.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(due) || due <= start)
    return false;
  const left = due - at;
  return left > 0 && left < (due - start) * SLA_RISK_SHARE;
}

/** The proposals the agent makes in one workspace: soonest due first. */
export function planSlaRisk(input: SlaRiskInput) {
  const tasks = new Set(input.openTasks.map((t) => `${t.case_id}:${t.title}`));
  const candidates: Candidate<'case_task_create'>[] = [];
  const timers = [...input.timers].sort(
    (a, b) => Date.parse(a.due_at) - Date.parse(b.due_at)
  );
  for (const t of timers) {
    const label = SLA_TIMER_LABELS[t.timer as SlaTimer];
    if (!label || !atRisk(t, input.now)) continue;
    const title = slaRiskTitle(label);
    if (tasks.has(`${t.case_id}:${title}`)) continue;
    const dueAt = new Date(Date.parse(t.due_at)).toISOString();
    candidates.push({
      caseId: t.case_id,
      tool: 'case_task_create',
      args: { caseId: t.case_id, title, dueAt },
      reason: slaRiskReason(label),
      since: new Date(Date.parse(t.started_at)).toISOString(),
    });
  }
  return screenCandidates({ ...input, agent: 'sla_risk' }, candidates);
}
