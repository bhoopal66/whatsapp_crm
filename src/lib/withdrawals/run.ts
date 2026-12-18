/**
 * The withdrawal agents and the 9 o'clock follow-up agent (migration 429),
 * run by the automations cron. Server-only; `admin` is the service role.
 *
 * - Interview agent: for a new request, reads the coordinator's chat with
 *   the customer (redacted first; fail closed: any refusal falls back to
 *   the fixed questions) and puts up to three questions to the coordinator.
 * - Feedback agent: once the coordinator has answered, asks the RO and the
 *   RO's team leader. The SQL moves the request to awaiting_leader when the
 *   last answer lands.
 * - Follow-up agent: once a day per workspace (after its run time, Dubai),
 *   records a check for every open case idle for the limit, with the
 *   contact the CRM saw and the day's questions, and WhatsApps the digest.
 *   In the same run (454) it asks each case's coordinator why the case is
 *   not submitted yet (every day it waits) and, in bank fulfilment, for
 *   the bank's feedback (every third day by default), then supersedes the
 *   reminders that are older or no longer apply.
 * - Notifier: every question not yet sent goes once to its person's
 *   WhatsApp (member_whatsapp_numbers) from the number for automatic
 *   messages (443), or without one on the workspace's chosen number, or
 *   another company number while that one is down (any-number.ts). One
 *   that certainly did not go out is tried again, an unclear one never.
 *
 * Nothing here contacts a customer, changes a stage or decides anything.
 * Never logs a phone number, a question or a message: ids and codes only.
 */
import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { AiError, type AiConfig } from '@/lib/ai/types';
import { logAiUsage, type LogAiUsageArgs } from '@/lib/ai/usage';
import { redact } from '@/lib/memory/redact';
import { sendFromAnyNumber } from '@/lib/staff-alerts/any-number';
import {
  sendStaffAlert,
  type StaffAlertSendOutcome,
  type StaffAlertSendRequest,
} from '@/lib/staff-alerts/send';
import type { StaffAlertVars } from '@/lib/staff-alerts/types';
import { splitError } from '@/lib/staff-alerts/view';
import { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import {
  loadAutomationNumber,
  loadChannels,
  type AutomationNumber,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import { sendTemplate, sendText } from '@/lib/whatsapp/provider';

import {
  caseLabel,
  dailyQuestions,
  digestMessage,
  fallbackCoordinatorQuestions,
  feedbackQuestions,
  INTERVIEW_SYSTEM_PROMPT,
  interviewPrompt,
  parseModelQuestions,
  questionLabel,
  questionsMessage,
  reminderQuestions,
  type AskedQuestion,
  type ContactKind,
  type DigestRow,
  type DueCase,
  type ReminderCase,
  type ReminderDigestRow,
  type ReminderKind,
} from './questions';

export const AGENT_PURPOSE = 'case_withdrawal_interview';
/** ai_usage_log.mode of the interview call (429 adds it to the CHECK). */
export const USAGE_MODE = 'case_withdrawal';
/** A question's send is given back this many times at most (429's claim). */
export const MAX_NOTIFY_ATTEMPTS = 5;

export interface WithdrawalRunDeps {
  now: () => Date;
  loadConfig: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<AiConfig | null>;
  generate: typeof generateReply;
  logUsage: (db: SupabaseClient, args: LogAiUsageArgs) => Promise<void>;
  loadChannels: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<WhatsAppChannel[]>;
  loadAutomation: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<AutomationNumber | null>;
  send: (req: StaffAlertSendRequest) => Promise<StaffAlertSendOutcome>;
  appUrl: string;
}

export function defaultWithdrawalDeps(
  admin: SupabaseClient
): WithdrawalRunDeps {
  return {
    now: () => new Date(),
    // The workspace's AI master switch holds: AI off = the fixed questions.
    loadConfig: (d, a) => loadAiConfig(d, a, { requireActive: true }),
    generate: generateReply,
    logUsage: logAiUsage,
    loadChannels,
    loadAutomation: loadAutomationNumber,
    send: (req) =>
      sendStaffAlert(
        { admin, sendText, sendTemplate, checkAutoStartAllowed },
        req
      ),
    appUrl: (process.env.NEXT_PUBLIC_SITE_URL ?? '').replace(/\/+$/, ''),
  };
}

async function rpc<T>(
  admin: SupabaseClient,
  fn: string,
  args: Record<string, unknown>
): Promise<T> {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.code ?? 'error'}`);
  return data as T;
}

interface WorkRow {
  request_id: string;
  account_id: string;
  case_id: string;
  step: 'ask_coordinator' | 'ask_feedback';
  reason: string;
  agent_id: string;
  coordinator_id: string | null;
  leader_id: string | null;
  requested_by: string;
}

/** The coordinator's questions: the model's when it answers usably, else the fixed set. */
export async function interviewQuestions(
  admin: SupabaseClient,
  deps: WithdrawalRunDeps,
  row: WorkRow
): Promise<{ questions: string[]; source: 'model' | 'fixed' }> {
  const fixed = {
    questions: fallbackCoordinatorQuestions(),
    source: 'fixed' as const,
  };
  const config = await deps.loadConfig(admin, row.account_id).catch(() => null);
  if (!config) return fixed;
  const chat = await rpc<
    Array<{ sender: string; body: string; sent_at: string }>
  >(admin, 'case_withdrawal_chat', {
    p_request: row.request_id,
    p_limit: 60,
  }).catch(() => null);
  if (!chat) return fixed;
  const reason = redact(row.reason);
  if (!reason.ok) return fixed;
  const lines: Array<{ sender: string; body: string; sentAt: string }> = [];
  for (const m of chat) {
    const r = redact(m.body);
    if (!r.ok) return fixed; // fail closed
    lines.push({ sender: m.sender, body: r.text, sentAt: String(m.sent_at) });
  }
  const usageArgs = {
    accountId: row.account_id,
    conversationId: null,
    mode: USAGE_MODE,
    provider: config.provider,
    model: config.model,
  } as const;
  try {
    const out = await deps.generate({
      config,
      systemPrompt: INTERVIEW_SYSTEM_PROMPT,
      messages: [
        { role: 'user', content: interviewPrompt(reason.text, lines) },
      ],
      model: config.model,
      purpose: AGENT_PURPOSE,
    });
    await deps
      .logUsage(admin, { ...usageArgs, usage: out.usage })
      .catch(() => undefined);
    const qs = parseModelQuestions(out.text);
    return qs ? { questions: qs, source: 'model' } : fixed;
  } catch (err) {
    // A billed call that failed (cut off, unsafe) is logged all the same.
    if (err instanceof AiError && err.usage)
      await deps
        .logUsage(admin, { ...usageArgs, usage: err.usage })
        .catch(() => undefined);
    return fixed;
  }
}

export interface WithdrawalTickResult {
  asked: number;
  failed: number;
}

export async function runWithdrawalAgents(
  admin: SupabaseClient,
  deps: WithdrawalRunDeps = defaultWithdrawalDeps(admin)
): Promise<WithdrawalTickResult> {
  const rows = await rpc<WorkRow[]>(admin, 'case_withdrawal_agent_work', {
    p_limit: 20,
  });
  let asked = 0;
  let failed = 0;
  for (const row of rows ?? []) {
    try {
      let questions: AskedQuestion[];
      if (row.step === 'ask_coordinator') {
        const who = row.coordinator_id ?? row.requested_by;
        const { questions: qs } = await interviewQuestions(admin, deps, row);
        questions = qs.map((q) => ({
          role: 'coordinator',
          user: who,
          question: q,
        }));
      } else {
        questions = feedbackQuestions({
          agentId: row.agent_id,
          leaderId: row.leader_id,
        });
      }
      await rpc<number>(admin, 'case_withdrawal_agent_ask', {
        p_request: row.request_id,
        p_step: row.step,
        p_questions: questions,
      });
      asked += 1;
    } catch (err) {
      failed += 1;
      const code = err instanceof Error ? err.message.slice(0, 200) : 'error';
      console.error('[withdrawals] agent step failed:', row.request_id, code);
      await admin
        .rpc('case_withdrawal_agent_error', {
          p_request: row.request_id,
          p_error: code,
        })
        .then(
          () => undefined,
          () => undefined
        );
    }
  }
  return { asked, failed };
}

/** YYYY-MM-DD of `now` in Dubai (UTC+4, no daylight saving). */
export function dubaiDay(now: Date): string {
  return new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
}

interface ReminderRow {
  case_id: string;
  kind: ReminderKind;
  coordinator_id: string | null;
  submission_ref: string | null;
  bank_code: string | null;
  submission_status: string | null;
  days: number;
}

interface DueRow {
  case_id: string;
  agent_id: string;
  coordinator_id: string | null;
  leader_id: string | null;
  contact_id: string | null;
  submission_ref: string | null;
  bank_code: string | null;
  idle_days: number;
  returning_today: boolean;
}

export interface FollowupRunResult {
  workspaces: number;
  checked: number;
  /** Coordinator reminders recorded (454), counted per case. */
  reminders: number;
  digests: number;
}

export async function runDailyFollowups(
  admin: SupabaseClient,
  deps: WithdrawalRunDeps = defaultWithdrawalDeps(admin)
): Promise<FollowupRunResult> {
  const runs = await rpc<
    Array<{
      account_id: string;
      idle_days: number;
      channel_id: string | null;
      digest_user_id: string | null;
      run_on: string;
    }>
  >(admin, 'case_followup_claim_runs', {});
  let checked = 0;
  let reminded = 0;
  let digests = 0;
  for (const run of runs ?? []) {
    const day = String(run.run_on);
    // One workspace failing must not stall the others, already leased.
    try {
      const due = await rpc<DueRow[]>(admin, 'case_followup_due', {
        p_account: run.account_id,
        p_idle_days: run.idle_days,
        p_today: day,
      });
      // 454: the coordinator's reminders, merged into the case's one check
      // of the day when the case is also idle (case_followup_record keeps
      // one check per case and day and ignores a second call's questions).
      const reminderRows = await rpc<ReminderRow[]>(
        admin,
        'case_coordinator_reminders_due',
        { p_account: run.account_id, p_today: day }
      );
      const reminders = new Map<string, ReminderCase>();
      for (const r of reminderRows ?? [])
        reminders.set(r.case_id, {
          caseId: r.case_id,
          kind: r.kind,
          coordinatorId: r.coordinator_id,
          submissionRef: r.submission_ref,
          bankCode: r.bank_code,
          submissionStatus: r.submission_status,
          days: r.days,
        });
      const digest: DigestRow[] = [];
      const reminderDigest: ReminderDigestRow[] = [];
      const noteReminder = (r: ReminderCase) => {
        reminderDigest.push({
          label: caseLabel(r),
          kind: r.kind,
          days: r.days,
          asked: r.coordinatorId !== null,
        });
      };
      let ranHere = 0;
      let remindedHere = 0;
      for (const d of due ?? []) {
        try {
          const since = new Date(
            deps.now().getTime() - Math.max(d.idle_days, 1) * 86_400_000
          );
          const contact = (
            await rpc<
              Array<{
                kind: ContactKind;
                call_id: string | null;
                at: string | null;
              }>
            >(admin, 'case_followup_contact', {
              p_account: run.account_id,
              p_contact: d.contact_id,
              p_since: since.toISOString(),
            })
          )?.[0] ?? { kind: 'none' as const, call_id: null, at: null };
          const c: DueCase = {
            caseId: d.case_id,
            agentId: d.agent_id,
            leaderId: d.leader_id,
            submissionRef: d.submission_ref,
            bankCode: d.bank_code,
            idleDays: d.idle_days,
            returningToday: d.returning_today,
          };
          const reminder = reminders.get(d.case_id) ?? null;
          await rpc(admin, 'case_followup_record', {
            p_account: run.account_id,
            p_case: d.case_id,
            p_day: day,
            p_idle: d.idle_days,
            p_kind: contact.kind,
            p_call: contact.call_id,
            p_questions: [
              ...dailyQuestions(c, {
                kind: contact.kind,
                at: contact.at,
              }),
              ...(reminder ? reminderQuestions(reminder) : []),
            ],
          });
          ranHere += 1;
          if (reminder) {
            reminders.delete(d.case_id);
            noteReminder(reminder);
            remindedHere += 1;
          }
          digest.push({
            label: caseLabel(c),
            idleDays: d.idle_days,
            contact: contact.kind,
            returningToday: d.returning_today,
          });
        } catch (err) {
          console.error(
            '[withdrawals] follow-up check failed:',
            d.case_id,
            err instanceof Error ? err.message.slice(0, 200) : 'error'
          );
        }
      }
      // Reminder cases that were not idle: a check of their own.
      const onlyReminders = reminders.size;
      let onlyRemindersOk = 0;
      for (const r of reminders.values()) {
        try {
          await rpc(admin, 'case_followup_record', {
            p_account: run.account_id,
            p_case: r.caseId,
            p_day: day,
            p_idle: r.days,
            p_kind: 'none',
            p_call: null,
            p_questions: reminderQuestions(r),
          });
          remindedHere += 1;
          onlyRemindersOk += 1;
          noteReminder(r);
        } catch (err) {
          console.error(
            '[withdrawals] coordinator reminder failed:',
            r.caseId,
            err instanceof Error ? err.message.slice(0, 200) : 'error'
          );
        }
      }
      // Every case failed: the day is not done. Leave the lease to lapse so
      // the next claim retries it.
      if (
        (due ?? []).length + onlyReminders > 0 &&
        ranHere + onlyRemindersOk === 0
      )
        continue;
      checked += ranHere;
      reminded += remindedHere;
      // The older reminders, and those whose case has moved on, are
      // superseded (one open question per case and kind). A failure here
      // only leaves an extra open question until tomorrow's run.
      await rpc<number>(admin, 'case_coordinator_reminder_sweep', {
        p_account: run.account_id,
      }).catch(() =>
        console.error('[withdrawals] reminder sweep failed:', run.account_id)
      );
      // Only now is the day done: a run that crashed above is claimed again
      // once its lease runs out (case_followup_claim_runs). Only the run that
      // marked the day sends the digest: one that outlived its lease and was
      // claimed again finishes twice, and the staff-alert key dedupes on
      // OpenWA alone.
      const firstToFinish = await rpc<boolean>(
        admin,
        'case_followup_finish_run',
        {
          p_account: run.account_id,
          p_run_on: day,
        }
      );
      if (firstToFinish === true && run.digest_user_id) {
        const sent = await sendToMember(admin, deps, {
          accountId: run.account_id,
          channelId: run.channel_id,
          automation: await deps.loadAutomation(admin, run.account_id),
          userId: run.digest_user_id,
          text: digestMessage(day, digest, reminderDigest),
          key: `case-followup-digest:${run.account_id}:${day}`,
          day,
        });
        if (sent === 'sent') digests += 1;
      }
    } catch (err) {
      console.error(
        '[withdrawals] follow-up run failed:',
        run.account_id,
        err instanceof Error ? err.message.slice(0, 200) : 'error'
      );
    }
  }
  return {
    workspaces: runs?.length ?? 0,
    checked,
    reminders: reminded,
    digests,
  };
}

function vars(fullName: string, day: string): StaffAlertVars {
  const name = fullName.trim();
  return {
    name,
    first_name: name.split(/\s+/)[0] ?? '',
    count: '',
    minimum: '',
    time: '',
    since: '',
    date: day,
    rule: 'Case follow-up',
  };
}

/** 'unclear': no clear answer from the gateway, so it may have gone out. */
type MemberSend = 'sent' | 'not_sent' | 'unclear';

/** Throws only before anything is sent. */
async function sendToMember(
  admin: SupabaseClient,
  deps: WithdrawalRunDeps,
  args: {
    accountId: string;
    /** The workspace's chosen number; null when it has chosen none. */
    channelId: string | null;
    /** Its number for automatic messages, if it has one. */
    automation: AutomationNumber | null;
    userId: string;
    text: string;
    key: string;
    phone?: string | null;
    name?: string | null;
    /** The date the message carries; the send day when omitted. */
    day?: string;
  }
): Promise<MemberSend> {
  if (!args.channelId && !args.automation) return 'not_sent';
  let phone = args.phone ?? null;
  let name = args.name ?? '';
  if (!phone) {
    const p = (
      await rpc<Array<{ full_name: string | null; phone: string | null }>>(
        admin,
        'case_followup_person',
        {
          p_account: args.accountId,
          p_user: args.userId,
        }
      )
    )?.[0];
    phone = p?.phone ?? null;
    name = p?.full_name ?? '';
  }
  if (!phone) return 'not_sent';
  const channels = await deps.loadChannels(admin, args.accountId);
  const { outcome: out } = await sendFromAnyNumber({
    wanted: channels.find((c) => c.id === args.channelId) ?? null,
    channels,
    automation: args.automation,
    send: deps.send,
    req: {
      accountId: args.accountId,
      template: null,
      phone,
      messageText: args.text,
      templateParams: [],
      vars: vars(name ?? '', args.day ?? dubaiDay(deps.now())),
      idempotencyKey: args.key,
    },
  });
  if (out.outcome === 'sent') return 'sent';
  console.error('[withdrawals] staff WhatsApp not sent:', out.error);
  // OpenWA's 503 leaves it open too (send.ts), and it drops a repeat only
  // under the same key: the person's next list of questions has another.
  const { code } = splitError(out.error);
  return code === 'uncertain' || code === 'gateway_unavailable'
    ? 'unclear'
    : 'not_sent';
}

interface ClaimedQuestion {
  question_id: string;
  asked_user: string;
  full_name: string | null;
  phone: string | null;
  purpose: string;
  submission_ref: string | null;
}

/**
 * Sends each person ONE WhatsApp per run listing their new questions
 * (claimed = marked, so at most once per question). A send that did not
 * go out gives the claim back (case_questions_notify_failed counts it; the
 * claim stops after MAX_NOTIFY_ATTEMPTS); one that may have gone out keeps
 * it, so nobody gets the same message twice. A person without a number is
 * skipped: their questions stay on the Case questions screen.
 */
export async function runQuestionNotifications(
  admin: SupabaseClient,
  deps: WithdrawalRunDeps = defaultWithdrawalDeps(admin)
): Promise<{ sent: number; skipped: number; givenBack: number }> {
  const accounts = await rpc<
    Array<{ account_id: string; channel_id: string | null }>
  >(admin, 'case_followup_enabled_accounts', {});
  let sent = 0;
  let skipped = 0;
  let givenBack = 0;
  for (const a of accounts ?? []) {
    // One workspace failing must not stall the others.
    try {
      const automation = await deps.loadAutomation(admin, a.account_id);
      // No number that could send now: the questions stay unclaimed, a
      // claim being one of their few tries.
      const canSend = automation
        ? automation.fallback || automation.channel.status === 'connected'
        : !!a.channel_id;
      if (!canSend) continue;
      const rows = await rpc<ClaimedQuestion[]>(
        admin,
        'case_questions_claim_notify',
        { p_account: a.account_id, p_limit: 50 }
      );
      const byPerson = new Map<string, ClaimedQuestion[]>();
      for (const q of rows ?? []) {
        const list = byPerson.get(q.asked_user) ?? [];
        list.push(q);
        byPerson.set(q.asked_user, list);
      }
      for (const [userId, qs] of byPerson) {
        const first = qs[0];
        if (!first.phone) {
          skipped += qs.length;
          continue;
        }
        const ids = qs.map((q) => q.question_id).sort();
        const result = await sendToMember(admin, deps, {
          accountId: a.account_id,
          channelId: a.channel_id,
          automation,
          userId,
          phone: first.phone,
          name: first.full_name,
          key: `case-questions:${createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 32)}`,
          text: questionsMessage({
            firstName: (first.full_name ?? '').trim().split(/\s+/)[0] ?? '',
            labels: qs.map((q) => questionLabel(q.submission_ref, q.purpose)),
            link: `${deps.appUrl}/withdrawals`,
          }),
        }).catch((): MemberSend => 'not_sent');
        if (result === 'sent') {
          sent += qs.length;
          continue;
        }
        skipped += qs.length;
        if (result === 'unclear') continue;
        const back = await rpc<number>(admin, 'case_questions_notify_failed', {
          p_account: a.account_id,
          p_questions: ids,
        }).catch(() => {
          console.error('[withdrawals] could not give back a failed send');
          return 0;
        });
        givenBack += back ?? 0;
      }
    } catch (err) {
      console.error(
        '[withdrawals] question notifications failed:',
        a.account_id,
        err instanceof Error ? err.message.slice(0, 200) : 'error'
      );
    }
  }
  return { sent, skipped, givenBack };
}
