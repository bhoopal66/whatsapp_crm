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
}

/** Chats written out; the rest are counted. */
export const LEADER_LISTED = 15;

const HOUR_MS = 3_600_000;

function hoursWaited(iso: string, now: number): string {
  const h = Math.max(4, Math.floor((now - Date.parse(iso)) / HOUR_MS));
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`;
}

export function leaderMessage(args: {
  firstName: string | null;
  chats: readonly LeaderChat[];
  now: number;
  appUrl: string;
}): string {
  const { chats, now, appUrl } = args;
  const n = chats.length;
  const head = [
    `${args.firstName ? `Hi ${args.firstName}` : 'Hi'}, ${n} ${n === 1 ? 'customer of your team is' : 'customers of your team are'} still waiting for a reply, 4 hours or more:`,
    '',
  ];
  const lines = chats.slice(0, LEADER_LISTED).map((c) => {
    const link = appUrl ? `\n  ${appUrl}/inbox?c=${c.conversation_id}` : '';
    return `• ${c.contact_name ?? 'A customer'}: ${c.agent_name}, waiting ${hoursWaited(c.waiting_since, now)}${link}`;
  });
  const more = n > LEADER_LISTED ? [`…and ${n - LEADER_LISTED} more.`] : [];
  const tail = ['', 'Please check in with them.'];
  let body = [...head, ...lines, ...more, ...tail].join('\n');
  // Drop listed chats from the end until it fits.
  let keep = lines.length;
  while (body.length > BRIEF_MESSAGE_MAX && keep > 1) {
    keep -= 1;
    body = [
      ...head,
      ...lines.slice(0, keep),
      `…and ${n - keep} more.`,
      ...tail,
    ].join('\n');
  }
  return body;
}

/** What the log keeps: the count only, never a name. */
export function leaderLogText(count: number, from: string): string {
  const what = `Customers still waiting: ${count}`;
  return from ? `${what} (from ${from})` : what;
}

export interface LeaderRunResult {
  sent: number;
  failed: number;
}

type LeaderDeps = Pick<
  MorningBriefRunDeps,
  'now' | 'sleep' | 'loadChannels' | 'loadAutomation' | 'send' | 'appUrl'
>;

export async function runLeaderAlerts(
  admin: SupabaseClient,
  deps: LeaderDeps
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
    const { data, error } = await admin.rpc('morning_brief_leader_claim', {
      p_now: startedAt.toISOString(),
    });
    if (error)
      throw new Error(`morning_brief_leader_claim failed: ${error.message}`);
    const claim = data as LeaderClaim | null;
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
          messageText: leaderMessage({
            firstName: firstName(claim.full_name),
            chats: claim.chats,
            now: deps.now().getTime(),
            appUrl: deps.appUrl,
          }),
          templateParams: [],
          vars: AS_WRITTEN,
          idempotencyKey: `morning_brief_leader:${claim.send_id}:${startedAt.getTime()}`,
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
      leaderLogText(claim.chats.length, from?.name ?? '')
    );
    const sent = outcome.outcome === 'sent';
    if (sent) out.sent += 1;
    else out.failed += 1;
  }
  return out;
}
