/**
 * The 9:00 run of the morning brief (453), every minute from the
 * automations cron. `morning_brief_claim` hands out one person at a time,
 * their send row already 'sending' ('skipped' without a number); the run
 * builds their brief, keeps it for the worklist, and sends the short
 * version from the number for automatic messages (443), or without one
 * from whichever company number is available (any-number.ts). After an
 * unclear answer nothing is repeated.
 *
 * One person's failure never stops the next. Never logs a phone number,
 * a name or a message. Server-only; `admin` is the service role.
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
  sendStaffAlert,
  staffAlertError,
  type StaffAlertSendOutcome,
  type StaffAlertSendRequest,
} from '@/lib/staff-alerts/send';
import { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import {
  loadAutomationNumber,
  loadChannels,
  type AutomationNumber,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import { sendTemplate, sendText } from '@/lib/whatsapp/provider';

import { buildBrief, storeBrief } from './build';
import { runEveningLists } from './evening';
import { runLeaderAlerts } from './leader';
import { briefLogText, briefMessage } from './message';
import { finish, firstName } from './send-log';
import type { BuiltBrief } from './types';

/** What morning_brief_claim (453) hands out. */
export interface MorningBriefClaim {
  send_id: string;
  account_id: string;
  user_id: string;
  full_name: string | null;
  /** Null: no number; the brief is only kept for the worklist. */
  phone: string | null;
  local_date: string;
  time_zone: string;
}

export interface MorningBriefRunDeps {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  build: (
    admin: SupabaseClient,
    claim: MorningBriefClaim,
    now: Date
  ) => Promise<BuiltBrief>;
  store: (
    admin: SupabaseClient,
    claim: MorningBriefClaim,
    brief: BuiltBrief
  ) => Promise<unknown>;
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

export interface MorningBriefRunResult {
  built: number;
  sent: number;
  failed: number;
  /** The team leaders' noon alerts (leader.ts). */
  leadersSent: number;
  leadersFailed: number;
  /** The team leaders' evening task lists (evening.ts, 460). */
  eveningSent: number;
  eveningFailed: number;
  /** Bells to writers of notes still unanswered at noon. */
  mentionBells: number;
  /** Bells 15 minutes before a meeting of the brief. */
  meetingBells: number;
}

function defaultDeps(admin: SupabaseClient): MorningBriefRunDeps {
  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    build: (db, claim, now) =>
      buildBrief(db, {
        accountId: claim.account_id,
        userId: claim.user_id,
        localDate: claim.local_date,
        zone: claim.time_zone,
        now,
      }),
    store: (db, claim, brief) =>
      storeBrief(
        db,
        {
          accountId: claim.account_id,
          userId: claim.user_id,
          localDate: claim.local_date,
        },
        brief
      ),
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

export async function runMorningBriefs(
  admin: SupabaseClient,
  overrides: Partial<MorningBriefRunDeps> = {}
): Promise<MorningBriefRunResult> {
  const deps = { ...defaultDeps(admin), ...overrides };
  // One moment for the whole run: the claim never hands back a row this
  // run has tried.
  const startedAt = deps.now();
  const out: MorningBriefRunResult = {
    built: 0,
    sent: 0,
    failed: 0,
    leadersSent: 0,
    leadersFailed: 0,
    eveningSent: 0,
    eveningFailed: 0,
    mentionBells: 0,
    meetingBells: 0,
  };
  const numbers = new Map<
    string,
    { channels: WhatsAppChannel[]; automation: AutomationNumber | null }
  >();

  while (
    deps.now().getTime() - startedAt.getTime() <
    STAFF_ALERT_RUN_BUDGET_MS
  ) {
    const { data, error } = await admin.rpc('morning_brief_claim', {
      p_now: startedAt.toISOString(),
    });
    if (error) {
      // The bells and the leaders' alerts below still run this tick.
      console.error(`[morning-brief] claim failed: ${error.message}`);
      break;
    }
    const claim = data as MorningBriefClaim | null;
    if (!claim) break;

    let brief: BuiltBrief;
    try {
      brief = await deps.build(admin, claim, deps.now());
      await deps.store(admin, claim, brief);
      out.built += 1;
    } catch (err) {
      console.error(
        '[morning-brief] build failed',
        claim.send_id,
        err instanceof Error ? err.message : 'error'
      );
      if (claim.phone) {
        // Nothing went out: not a code of NOTHING_SENT, so it is not
        // handed out again today.
        await finish(
          admin,
          claim.send_id,
          {
            outcome: 'failed',
            text: null,
            error: 'build_failed',
          },
          ''
        );
      }
      out.failed += 1;
      continue;
    }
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
      const text = briefMessage({
        firstName: firstName(claim.full_name),
        localDate: claim.local_date,
        zone: claim.time_zone,
        now: deps.now().getTime(),
        items: brief.items,
        today: brief.today,
        appUrl: deps.appUrl,
      });
      const res = await sendFromAnyNumber({
        wanted: 'any',
        channels: loaded.channels,
        automation: loaded.automation,
        send: deps.send,
        req: {
          accountId: claim.account_id,
          template: null,
          phone: claim.phone,
          messageText: text,
          templateParams: [],
          vars: AS_WRITTEN,
          idempotencyKey: `morning_brief:${claim.send_id}:${startedAt.getTime()}`,
        },
      });
      outcome = res.outcome;
      from = res.from;
    } catch (err) {
      // No number was asked yet: a send that throws does not land here.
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
      briefLogText(brief.items, brief.today, from?.name ?? '')
    );
    if (outcome.outcome === 'sent') out.sent += 1;
    else out.failed += 1;
  }
  // Then the noon alerts, from the same minute's tick: the bells to the
  // writers of unanswered notes, and the team leaders' WhatsApp. Each step
  // on its own: one that fails never stops the next.
  await step('mention bells', async () => {
    const { data, error } = await admin.rpc('morning_brief_mention_bells', {
      p_now: startedAt.toISOString(),
    });
    if (error) throw new Error(error.message);
    out.mentionBells = typeof data === 'number' ? data : 0;
  });
  // Every tick: 15 minutes before each meeting of today's briefs.
  await step('meeting bells', async () => {
    const { data, error } = await admin.rpc('morning_brief_meeting_bells', {
      p_now: startedAt.toISOString(),
    });
    if (error) throw new Error(error.message);
    out.meetingBells = typeof data === 'number' ? data : 0;
  });
  await step('leader alerts', async () => {
    const leaders = await runLeaderAlerts(admin, deps);
    out.leadersSent = leaders.sent;
    out.leadersFailed = leaders.failed;
  });
  // The evening task lists (460): their own window, the same tick.
  await step('evening task lists', async () => {
    const evening = await runEveningLists(admin, deps);
    out.eveningSent = evening.sent;
    out.eveningFailed = evening.failed;
  });
  return out;
}

/** Runs one step of the tick; a failure is logged and the run goes on. */
async function step(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    console.error(
      `[morning-brief] ${name} failed: ${err instanceof Error ? err.message : 'error'}`
    );
  }
}
