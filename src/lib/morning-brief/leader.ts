/**
 * The team leader's noon alert (453, bhoopal 2026-12-18): when customers
 * of the leader's team are still waiting 4 hours or more at the
 * workspace's leader time, the leader gets one WhatsApp listing them.
 * `morning_brief_leader_claim` decides who and which chats; this file
 * writes the message (pure) and runs the sends. The log keeps only the
 * count: the message names customers.
 *
 * Server-only for `runLeaderAlerts`; `admin` is the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AS_WRITTEN,
  sendFromAnyNumber,
  type AnyNumberResult,
} from '@/lib/staff-alerts/any-number';
import {
  STAFF_ALERT_RUN_BUDGET_MS,
  STAFF_ALERT_SEND_GAP_MS,
} from '@/lib/staff-alerts/runner';
import {
  staffAlertError,
  type StaffAlertSendOutcome,
} from '@/lib/staff-alerts/send';
import type {
  AutomationNumber,
  WhatsAppChannel,
} from '@/lib/whatsapp/channels';

import { BRIEF_MESSAGE_MAX } from './message';
import type { MorningBriefRunDeps } from './run';
import { finish, firstName } from './send-log';

/** One chat as `morning_brief_leader_claim` hands it out. */
export interface LeaderChat {
  conversation_id: string;
  contact_name: string | null;
  agent_name: string;
  waiting_since: string;
}

/** One reminder 3 days or more overdue, as the claim hands it out. */
export interface LeaderTask {
  task_id: string;
  title: string;
  contact_name: string | null;
  agent_name: string;
  due_at: string;
}

export interface LeaderClaim {
  send_id: string;
  account_id: string;
  user_id: string;
  full_name: string | null;
  /** Null: no number; nothing is sent, the row says why. */
  phone: string | null;
  local_date: string;
  time_zone: string;
  chats: LeaderChat[];
  tasks: LeaderTask[];
}

/** Chats written out; the rest are counted. */
export const LEADER_LISTED = 15;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function hoursWaited(iso: string, now: number): string {
  const h = Math.max(4, Math.floor((now - Date.parse(iso)) / HOUR_MS));
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`;
}

export function leaderMessage(args: {
  firstName: string | null;
  chats: readonly LeaderChat[];
  tasks?: readonly LeaderTask[];
  now: number;
  appUrl: string;
}): string {
  const { chats, now, appUrl } = args;
  const tasks = args.tasks ?? [];
  const hi = args.firstName ? `Hi ${args.firstName}` : 'Hi';
  const head = [`${hi}, your team needs a hand:`];

  const chatLines = chats.map((c) => {
    const link = appUrl ? `\n  ${appUrl}/inbox?c=${c.conversation_id}` : '';
    return `• ${c.contact_name ?? 'A customer'}: ${c.agent_name}, waiting ${hoursWaited(c.waiting_since, now)}${link}`;
  });
  const taskLines = tasks.map((k) => {
    const days = Math.max(3, Math.floor((now - Date.parse(k.due_at)) / DAY_MS));
    const who = k.contact_name ? ` (${k.contact_name})` : '';
    return `• "${k.title}"${who}: ${k.agent_name}, ${days} days overdue`;
  });

  const build = (chatKeep: number, taskKeep: number) => {
    const out = [...head];
    if (chats.length > 0) {
      const n = chats.length;
      out.push(
        '',
        `${n} ${n === 1 ? 'customer is' : 'customers are'} still waiting for a reply, 4 hours or more:`,
        ...chatLines.slice(0, chatKeep)
      );
      if (n > chatKeep) out.push(`…and ${n - chatKeep} more.`);
    }
    if (tasks.length > 0) {
      const n = tasks.length;
      out.push(
        '',
        `${n} ${n === 1 ? 'reminder is' : 'reminders are'} 3 days or more overdue:`,
        ...taskLines.slice(0, taskKeep)
      );
      if (n > taskKeep) out.push(`…and ${n - taskKeep} more.`);
    }
    out.push('', 'Please check in with them.');
    return out.join('\n');
  };

  let chatKeep = Math.min(chats.length, LEADER_LISTED);
  let taskKeep = Math.min(tasks.length, LEADER_LISTED);
  let body = build(chatKeep, taskKeep);
  // Drop listed lines, reminders first, until it fits.
  while (body.length > BRIEF_MESSAGE_MAX && chatKeep + taskKeep > 1) {
    if (taskKeep > 0) taskKeep -= 1;
    else chatKeep -= 1;
    body = build(chatKeep, taskKeep);
  }
  return body;
}

/** What the log keeps: the count only, never a name. */
export function leaderLogText(
  chats: number,
  tasks: number,
  from: string
): string {
  const what = `Team needs a hand: ${chats} waiting, ${tasks} overdue`;
  return from ? `${what} (from ${from})` : what;
}

export interface LeaderRunResult {
  sent: number;
  failed: number;
}

export type LeaderDeps = Pick<
  MorningBriefRunDeps,
  'now' | 'sleep' | 'loadChannels' | 'loadAutomation' | 'send' | 'appUrl'
>;

export async function runLeaderAlerts(
  admin: SupabaseClient,
  deps: LeaderDeps
): Promise<LeaderRunResult> {
  return runClaimedSends<LeaderClaim>(admin, deps, {
    rpc: 'morning_brief_leader_claim',
    key: 'morning_brief_leader',
    message: (claim, now) =>
      leaderMessage({
        firstName: firstName(claim.full_name),
        chats: claim.chats,
        tasks: claim.tasks ?? [],
        now,
        appUrl: deps.appUrl,
      }),
    logText: (claim, from) =>
      leaderLogText(claim.chats.length, claim.tasks?.length ?? 0, from),
  });
}

/** What every claim of a leader's message (noon, evening) carries. */
export interface ClaimedSend {
  send_id: string;
  account_id: string;
  phone: string | null;
}

/**
 * Claims and sends one leader message after another until the claim
 * answers NULL or the run's budget is spent: the noon alert and the
 * evening task list (460) share it. `logText` must hold no customer name.
 */
export async function runClaimedSends<C extends ClaimedSend>(
  admin: SupabaseClient,
  deps: LeaderDeps,
  spec: {
    rpc: string;
    key: string;
    message: (claim: C, now: number) => string;
    logText: (claim: C, from: string) => string;
  }
): Promise<LeaderRunResult> {
  const startedAt = deps.now();
  const out: LeaderRunResult = { sent: 0, failed: 0 };
  const numbers = new Map<
    string,
    { channels: WhatsAppChannel[]; automation: AutomationNumber | null }
  >();

  while (
    deps.now().getTime() - startedAt.getTime() <
    STAFF_ALERT_RUN_BUDGET_MS
  ) {
    const { data, error } = await admin.rpc(spec.rpc, {
      p_now: startedAt.toISOString(),
    });
    if (error) throw new Error(`${spec.rpc} failed: ${error.message}`);
    const claim = data as C | null;
    if (!claim) break;
    if (!claim.phone) continue;

    if (out.sent + out.failed > 0) await deps.sleep(STAFF_ALERT_SEND_GAP_MS);
    let outcome: StaffAlertSendOutcome = {
      outcome: 'failed',
      text: null,
      error: 'number_disconnected',
    };
    let from: AnyNumberResult['from'] = null;
    try {
      let loaded = numbers.get(claim.account_id);
      if (!loaded) {
        loaded = {
          automation: await deps.loadAutomation(admin, claim.account_id),
          channels: await deps.loadChannels(admin, claim.account_id),
        };
        numbers.set(claim.account_id, loaded);
      }
      const res = await sendFromAnyNumber({
        wanted: 'any',
        channels: loaded.channels,
        automation: loaded.automation,
        send: deps.send,
        req: {
          accountId: claim.account_id,
          template: null,
          phone: claim.phone,
          messageText: spec.message(claim, deps.now().getTime()),
          templateParams: [],
          vars: AS_WRITTEN,
          idempotencyKey: `${spec.key}:${claim.send_id}:${startedAt.getTime()}`,
        },
      });
      outcome = res.outcome;
      from = res.from;
    } catch (err) {
      outcome = {
        outcome: 'failed',
        text: null,
        error: staffAlertError(
          'number_disconnected',
          err instanceof Error ? err.message : String(err),
          claim.phone
        ),
      };
    }
    await finish(
      admin,
      claim.send_id,
      outcome,
      spec.logText(claim, from?.name ?? '')
    );
    if (outcome.outcome === 'sent') out.sent += 1;
    else out.failed += 1;
  }
  return out;
}
