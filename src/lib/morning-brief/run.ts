/**
 * The 9:00 run of the morning brief (453), every minute from the
 * automations cron. `morning_brief_claim` hands out one person at a time,
 * their send row already 'sending' ('skipped' without a number); the run
 * builds their brief, keeps it for the worklist, and sends the short
 * version from the number for automatic messages (443), or without one
 * from whichever company number is available (any-number.ts). After an
 * unclear answer nothing is repeated.
 *
 * Drafts (458) travel only from the number for automatic messages, where
 * the answer is read. A brief that certainly did not go out takes its
 * drafts with it (dropReadyDrafts); another number then sends the brief
 * without them.
 *
 * One person's failure never stops the next. Never logs a phone number,
 * a name or a message. Server-only; `admin` is the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AS_WRITTEN,
  NOTHING_SENT,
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
  draftsMessage,
  dropReadyDrafts,
  makeBriefDrafts,
  type WaDraft,
} from './agent-drafts';
import { buildBrief, storeBrief } from './build';
import { runEveningLists } from './evening';
import { runHoldingReplies } from './holding';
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
  /** 458: what the brief may do by itself in a workspace. */
  switches: (db: SupabaseClient, accountId: string) => Promise<AgentSwitches>;
  drafts: typeof makeBriefDrafts;
  holding: (db: SupabaseClient) => Promise<{ sent: number; failed: number }>;
}

/** morning_brief_agent_switches (458). */
export interface AgentSwitches {
  reply_approve: boolean;
  internal_work: boolean;
  holding_reply: boolean;
}

const SWITCHES_OFF: AgentSwitches = {
  reply_approve: false,
  internal_work: false,
  holding_reply: false,
};

async function readSwitches(
  db: SupabaseClient,
  accountId: string
): Promise<AgentSwitches> {
  const { data, error } = await db.rpc('morning_brief_agent_switches', {
    p_account: accountId,
  });
  // Off when it cannot be read: the brief still goes, doing nothing more.
  if (error || !data) return SWITCHES_OFF;
  return { ...SWITCHES_OFF, ...(data as Partial<AgentSwitches>) };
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
  /** 458: reminders moved, chats handed over, holding replies. */
  remindersMoved: number;
  chatsHanded: number;
  holdingSent: number;
  holdingFailed: number;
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
    switches: readSwitches,
    drafts: makeBriefDrafts,
    holding: (db) => runHoldingReplies(db),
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
    remindersMoved: 0,
    chatsHanded: 0,
    holdingSent: 0,
    holdingFailed: 0,
  };
  const switchesOf = new Map<string, AgentSwitches>();
  const switchesFor = async (accountId: string) => {
    let got = switchesOf.get(accountId);
    if (!got) {
      got = await deps.switches(admin, accountId);
      switchesOf.set(accountId, got);
    }
    return got;
  };
  const numbers = new Map<
    string,
    { channels: WhatsAppChannel[]; automation: AutomationNumber | null }
  >();
  const numbersFor = async (accountId: string) => {
    let loaded = numbers.get(accountId);
    if (!loaded) {
      loaded = {
        automation: await deps.loadAutomation(admin, accountId),
        channels: await deps.loadChannels(admin, accountId),
      };
      numbers.set(accountId, loaded);
    }
    return loaded;
  };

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

    const switches = await switchesFor(claim.account_id);
    // Internal work (458): reminders 2 days late move to today before the
    // brief is built, so they show among today's.
    let moved = 0;
    if (switches.internal_work) {
      const { data: n, error: moveError } = await admin.rpc(
        'morning_brief_move_reminders',
        {
          p_account: claim.account_id,
          p_user: claim.user_id,
          p_now: startedAt.toISOString(),
        }
      );
      if (moveError)
        console.error(
          '[morning-brief] reminders not moved',
          moveError.code ?? ''
        );
      moved = typeof n === 'number' ? n : 0;
      out.remindersMoved += moved;
    }

    const day = {
      accountId: claim.account_id,
      userId: claim.user_id,
      localDate: claim.local_date,
    };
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
        if (switches.reply_approve) await dropReadyDrafts(admin, day);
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

    // Drafts approved by a WhatsApp answer (458): only for somebody who
    // gets the brief on WhatsApp, and only where the workspace has its
    // number for automatic messages: answers are read on that number
    // alone (the OpenWA webhook), so elsewhere a "1" would go unheard.
    let drafts: WaDraft[] = [];
    if (switches.reply_approve) {
      try {
        const { automation } = await numbersFor(claim.account_id);
        if (automation)
          drafts = await deps.drafts(admin, { ...day, items: brief.items });
      } catch {
        drafts = [];
        // Some may have been kept before it failed.
        await dropReadyDrafts(admin, day);
      }
    }

    if (out.sent + out.failed > 0) await deps.sleep(STAFF_ALERT_SEND_GAP_MS);
    let outcome: StaffAlertSendOutcome = {
      outcome: 'failed',
      text: null,
      error: 'number_disconnected',
    };
    let from: AnyNumberResult['from'] = null;
    try {
      const loaded = await numbersFor(claim.account_id);
      const phone = claim.phone;
      const sendBrief = (
        carried: readonly WaDraft[],
        via: {
          channels: readonly WhatsAppChannel[];
          automation: AutomationNumber | null;
        },
        keySuffix = ''
      ) =>
        sendFromAnyNumber({
          wanted: 'any',
          ...via,
          send: deps.send,
          req: {
            accountId: claim.account_id,
            template: null,
            phone,
            messageText: briefMessage({
              firstName: firstName(claim.full_name),
              localDate: claim.local_date,
              zone: claim.time_zone,
              now: deps.now().getTime(),
              items: brief.items,
              today: brief.today,
              appUrl: deps.appUrl,
              moved,
              drafts: draftsMessage(carried),
              numbersAreDrafts: switches.reply_approve,
            }),
            templateParams: [],
            vars: AS_WRITTEN,
            idempotencyKey: `morning_brief:${claim.send_id}:${startedAt.getTime()}${keySuffix}`,
          },
        });
      const { automation } = loaded;
      let res: AnyNumberResult;
      if (drafts.length > 0 && automation) {
        res = await sendBrief(drafts, {
          channels: [],
          automation: { ...automation, fallback: false },
        });
        const own = res.outcome;
        // While the drafts cannot be deleted no other number sends: a
        // brief that arrives makes them count as read (the claim).
        if (
          !mayHaveGone(own) &&
          (await dropReadyDrafts(admin, day)) &&
          automation.fallback &&
          own.outcome !== 'sent' &&
          own.outcome !== 'retry' &&
          NOTHING_SENT.includes(splitError(own.error).code)
        ) {
          const other = await sendBrief(
            [],
            { channels: loaded.channels, automation: null },
            ':other'
          );
          if (mayHaveGone(other.outcome) || other.outcome.outcome === 'retry')
            res = other;
        }
      } else {
        res = await sendBrief([], loaded);
      }
      outcome = res.outcome;
      from = res.from;
    } catch (err) {
      if (drafts.length > 0) await dropReadyDrafts(admin, day);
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
  // 458: a waiting customer of somebody away goes to a free teammate, and
  // customers waiting long enough get a holding reply.
  await step('hand-over', async () => {
    const { data, error } = await admin.rpc('morning_brief_hand_over', {
      p_now: startedAt.toISOString(),
    });
    if (error) throw new Error(error.message);
    out.chatsHanded = typeof data === 'number' ? data : 0;
  });
  await step('holding replies', async () => {
    const held = await deps.holding(admin);
    out.holdingSent = held.sent;
    out.holdingFailed = held.failed;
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

/** The gateway may have the message: its drafts may have been read. */
function mayHaveGone(outcome: StaffAlertSendOutcome): boolean {
  return (
    outcome.outcome === 'sent' ||
    ['uncertain', 'gateway_unavailable'].includes(
      splitError(outcome.error).code
    )
  );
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
