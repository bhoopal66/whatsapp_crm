/**
 * From the model's answer about a call to what the person sees: a short
 * summary, and at most two follow-up tasks as cards to confirm. The
 * model gives a due date only as whole days from today (0-14); the date
 * is worked out here, 10:00 Dubai time, so it can never pick a past or
 * far-off moment. Pure, so every rule is tested.
 */
import { cleanText } from '@/lib/assist/confirm';
import { extractJson } from '@/lib/chat-assist/actions';

import {
  CALL_TASK_TITLE_MAX,
  parseCallToolArgs,
  type CallTaskArgs,
} from './tools';

export const CALL_ASSIST_MAX_TASKS = 2;
export const CALL_SUMMARY_MAX = 1_200;
const WHY_MAX = 200;
const DUE_DAYS_MAX = 14;

export interface PlannedCallTask {
  tool: 'call_create_task';
  args: CallTaskArgs;
  why: string;
}

export interface CallAssistPlan {
  summary: string;
  tasks: PlannedCallTask[];
}

const oneLine = (v: unknown): string =>
  typeof v === 'string' ? cleanText(v).replace(/\s+/g, ' ').trim() : '';
const clip = (s: string, n: number): string =>
  s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`;

/** `hour`:00 in Dubai (UTC+4, no daylight saving), `days` from `now`'s Dubai date. */
export function dubaiAt(now: Date, days: number, hour: number): string {
  const dubai = new Date(now.getTime() + 4 * 3_600_000);
  const d = new Date(
    Date.UTC(
      dubai.getUTCFullYear(),
      dubai.getUTCMonth(),
      dubai.getUTCDate() + days,
      hour - 4,
      0,
      0
    )
  );
  return d.toISOString();
}

/** 10:00 in Dubai, `days` from today's Dubai date. */
export const dubaiMorning = (now: Date, days: number): string =>
  dubaiAt(now, days, 10);

export function planCallAssist(
  modelText: string,
  refs: { callId: string; now: Date }
): CallAssistPlan {
  const parsed = extractJson(modelText);
  const obj =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  const summary = clip(
    typeof obj?.summary === 'string'
      ? cleanText(obj.summary)
          .replace(/[ \t]+/g, ' ')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
      : '',
    CALL_SUMMARY_MAX
  );
  const list = Array.isArray(obj?.tasks) ? (obj.tasks as unknown[]) : [];
  const tasks: PlannedCallTask[] = [];
  const titles = new Set<string>();
  for (const raw of list) {
    if (tasks.length >= CALL_ASSIST_MAX_TASKS) break;
    if (!raw || typeof raw !== 'object') continue;
    const t = raw as Record<string, unknown>;
    const title = clip(oneLine(t.title), CALL_TASK_TITLE_MAX);
    if (!title || titles.has(title.toLowerCase())) continue;
    const days = t.dueInDays;
    let dueAt: string | null = null;
    if (typeof days === 'number' && Number.isInteger(days)) {
      if (days < 0 || days > DUE_DAYS_MAX) continue;
      dueAt = dubaiMorning(refs.now, days);
      // Today's 10:00 has passed: 18:00 today, else tomorrow morning.
      const past = (iso: string) =>
        new Date(iso).getTime() <= refs.now.getTime();
      if (past(dueAt)) dueAt = dubaiAt(refs.now, days, 18);
      if (past(dueAt)) dueAt = dubaiMorning(refs.now, days + 1);
    }
    const args = parseCallToolArgs('call_create_task', {
      callId: refs.callId,
      title,
      dueAt,
    });
    if (!args) continue;
    titles.add(title.toLowerCase());
    tasks.push({
      tool: 'call_create_task',
      args,
      why: clip(oneLine(t.why), WHY_MAX),
    });
  }
  return { summary, tasks };
}
