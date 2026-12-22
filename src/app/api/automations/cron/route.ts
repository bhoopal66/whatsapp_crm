import { FAIR_PAGE, fairDueRows } from '@/lib/cron/fair';
import { timingSafeEqual } from 'node:crypto';
import { NextResponse, after } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  failInterruptedExecutions,
  resumePendingExecution,
} from '@/lib/automations/engine';
import type { AutomationContext } from '@/lib/automations/engine';
import {
  everyInterval,
  runChannelHealthCheck,
} from '@/lib/whatsapp/channel-health';
import {
  runMeetingLapseSweep,
  runSeatAccessSweep,
  runSilentSeatSweep,
} from '@/lib/meetings/lapse';
import { runHrSweep } from '@/lib/hr/sweep';
import { runDeskDigests } from '@/lib/desk/digest';
import { sendDeskDigest } from '@/lib/desk/digest-send';
import { runCaseCsat } from '@/lib/cases/csat';
import { runGroupIntakeRetry } from '@/lib/desk/group-intake-retry';
import { sendCaseCsat } from '@/lib/cases/csat-send';
import { runFundingMessages } from '@/lib/cases/funding-run';
import {
  runDeskJudgeDemotions,
  runDeskFileRescans,
  runDeskJudgments,
} from '@/lib/desk/judge-runner';
import {
  runDeskDocTasks,
  runDeskQueueAlerts,
  runDeskTrayEscalation,
} from '@/lib/desk/escalate';
import { runHrAutomsgDrain, runHrAutomsgNudges } from '@/lib/hr/automsg/drain';
import { runTeamActivityAlertSweep } from '@/lib/team-activity/alert-sweep';
import { runResponseEscalationSweep } from '@/lib/response-times/sweep';
import { runJourneyTick } from '@/lib/journeys/host/tick';
import { runTimeBasedAutomations } from '@/lib/automations/time-based-run';
import { reconcileCreatingRooms } from '@/lib/deal-rooms/reconcile';
import { runSubmissionGroupsCron } from '@/lib/submission-groups/cron';
import { evaluateCaseSla, sweepCaseGroupEnds } from '@/lib/cases/cron';
import { caseSlaStore, caseStore } from '@/lib/cases/server';
import { runCaseRulesSweep } from '@/lib/cases/rules';
import { memoryStore } from '@/lib/memory/server';
import { runKbGapRecomputePass } from '@/lib/kb/gap-recompute';
import { runKbLearning } from '@/lib/kb/learn-run';
import { runBrainTestsTick } from '@/lib/brain-sync/test-runner';
import { drainWebhookOutbox, purgeWebhookOutbox } from '@/lib/webhooks/outbox';
import { purgeMessageKeys } from '@/lib/api/v1/message-keys';
import { runInboundQueueTick } from '@/lib/whatsapp/inbound-drain';
import { runInboundMediaRetry } from '@/lib/whatsapp/inbound-media-retry';
import { runPbxCron } from '@/lib/pbx/housekeeping';
import { runWaHistoryHousekeeping } from '@/lib/wa-history/housekeeping';
import { runChatFileSweep } from '@/lib/chat/file-cleanup';
import { runMissedMessages } from '@/lib/whatsapp/missed-messages';
import { runPersonalHistoryImportTick } from '@/lib/whatsapp/personal-history-import';
import { runPersonalGroupImportTick } from '@/lib/groups/personal-group-import';
import { runReconnectReminders } from '@/lib/whatsapp/reconnect-reminders';
import { runStaffAlerts } from '@/lib/staff-alerts/runner';
import { runToSubmitAlerts } from '@/lib/staff-alerts/to-submit-run';
import { runUnfundedStaff } from '@/lib/staff-alerts/unfunded-run';
import { runMorningBriefs } from '@/lib/morning-brief/run';
import { runChangeChecks } from '@/lib/change-checks/runner';
import { runCaseAgents } from '@/lib/agent-work/agents/runner';
import { runOwnerDrafts } from '@/lib/ai/owner-drafts';
import { expireProposals } from '@/lib/agent-work/proposals';
import {
  runDailyFollowups,
  runQuestionNotifications,
  runWithdrawalAgents,
} from '@/lib/withdrawals/run';
import { runStagedMediaSweep } from '@/lib/storage/staged-media-sweep';
import { retentionRunner } from '@/lib/privacy/retention';
import { runCaseReviewTick } from '@/lib/case-review/review';
import { runDocReadingTickNow } from '@/lib/doc-reading/server';
import { runAutoReviewsNow } from '@/lib/agent-reviews/auto-server';
import { dispatchPush } from '@/lib/push/dispatch';
import { runRecurringReminders } from '@/lib/calendar/reminders';
import { ConfirmationGate } from '@/lib/assist/confirm';
import { RateLimiter } from '@/lib/assist/rate';
import { refreshLiveSessions } from '@/lib/notetaker/sessions';
import { singleFlight } from '@/lib/single-flight';
import { serverErrorResponse } from '@/lib/api/server-error';

/**
 * The channel health sweep rides along on this cron, at most once per
 * 5 minutes per process. It has its own endpoint
 * (/api/whatsapp/health/cron), but the production server's crontab
 * already pings this one every minute and cannot be changed yet, so
 * without this the monitor would never run there. Once the pinger calls
 * the dedicated path this is merely redundant: a transition is written
 * conditionally, so two overlapping sweeps do not both alert for it.
 */
const healthCheckDue = everyInterval(5 * 60_000);

function scheduleChannelHealthCheck() {
  try {
    if (!healthCheckDue()) return;
    // after(): the response (and the automation work before it) never
    // waits on up to a minute of gateway probes, and the sweep is
    // awaited inside the callback so the runtime does not cut it off.
    after(async () => {
      try {
        const summary = await runChannelHealthCheck(supabaseAdmin());
        if (summary.changed > 0 || summary.failed > 0) {
          console.log('[automations-cron] channel health:', summary);
        }
      } catch (err) {
        console.error(
          '[automations-cron] channel health sweep failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the channel health sweep:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Instant meetings (Start now: no scheduled_start) have no end, so this
 * ends one nobody has been in for 10 minutes. At most once per 5 minutes
 * per process, inside after(); an overlapping run changes nothing because
 * the update is conditional on the meeting still being scheduled.
 */
const meetingLapseDue = everyInterval(5 * 60_000);

function scheduleMeetingLapseSweep() {
  try {
    if (!meetingLapseDue()) return;
    after(async () => {
      try {
        const summary = await runMeetingLapseSweep(supabaseAdmin());
        if (summary.ended > 0) {
          console.log('[automations-cron] meeting lapse:', summary);
        }
      } catch (err) {
        console.error(
          '[automations-cron] meeting lapse sweep failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the meeting lapse sweep:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Every minute: the seat of someone who is no longer live staff of the
 * meeting's workspace is closed and cut. Under a minute, so a tick a
 * little early is not skipped.
 */
const seatAccessDue = everyInterval(45_000);

function scheduleSeatAccessSweep() {
  try {
    if (!seatAccessDue()) return;
    after(async () => {
      try {
        const summary = await runSeatAccessSweep(supabaseAdmin());
        if (summary.cut > 0) {
          console.log('[automations-cron] meeting access:', summary);
        }
      } catch (err) {
        console.error(
          '[automations-cron] meeting access sweep failed:',
          err instanceof Error ? err.message : err
        );
      }
      try {
        const summary = await runSilentSeatSweep(supabaseAdmin());
        if (summary.cut > 0) {
          console.log('[automations-cron] meeting silent seats:', summary);
        }
      } catch (err) {
        console.error(
          '[automations-cron] meeting silent seat sweep failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the meeting access sweep:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The Team activity alert sweep (migration 068) rides along the same
 * way: at most once per 5 minutes per process, inside after(). It
 * alerts once per person or number per day, so an overlapping run
 * changes nothing.
 */
const teamActivitySweepDue = everyInterval(5 * 60_000);

function scheduleTeamActivitySweep() {
  try {
    if (!teamActivitySweepDue()) return;
    after(async () => {
      const summary = await runTeamActivityAlertSweep(supabaseAdmin());
      if (summary && summary.alerts > 0) {
        console.log('[automations-cron] team activity alerts:', summary);
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the team activity sweep:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Response-time escalation (migration 237): customers waiting past the
 * workspace's response target ring the assignee, past twice it their
 * team leader (else owners and admins), and an unassigned chat rings
 * owners and admins. Off until a workspace switches it on. At most once
 * per 5 minutes per process, inside after(); the SQL rings each level
 * once per waiting episode, so an overlapping run changes nothing.
 * runResponseEscalationSweep never throws; a failure is only logged.
 */
const responseSweepDue = everyInterval(5 * 60_000);

function scheduleResponseEscalation() {
  try {
    if (!responseSweepDue()) return;
    after(async () => {
      const summary = await runResponseEscalationSweep(supabaseAdmin());
      if (summary && (summary.notifications > 0 || summary.failed > 0)) {
        console.log('[automations-cron] response escalation:', summary);
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the response escalation:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Team-chat files no live message carries (migration 087's
 * chat_orphan_files: a deleted or erased message's file the delete route
 * did not reach, or an upload never posted, older than 24 hours) are
 * removed with the service role. At most once per 15 minutes per
 * process, inside after(), at most 500 per run; failures are only
 * logged: such a file is already unreadable, the next run retries it.
 */
const chatFileSweepDue = everyInterval(15 * 60_000);

function scheduleChatFileSweep() {
  try {
    if (!chatFileSweepDue()) return;
    after(async () => {
      try {
        const summary = await runChatFileSweep(supabaseAdmin());
        if (summary.failed.length > 0) {
          console.error(
            `[automations-cron] chat file sweep left ${summary.failed.length} of ${summary.found} file(s):`,
            summary.failed
          );
        } else if (summary.found > 0) {
          console.log(
            '[automations-cron] chat file sweep removed',
            summary.deleted
          );
        }
      } catch (err) {
        console.error(
          '[automations-cron] chat file sweep failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the chat file sweep:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The meeting note taker (migration 359): every live bot's transcript and
 * status from the workspace's Vexa server, and the notes once a meeting
 * is over. At most once per 2 minutes per process, inside after(), ten
 * sessions per run; a failure is only logged and lands on the session. A
 * run can outlast the 2 minutes (each Vexa call may take 15 s, plus the
 * AI notes), so a tick that finds the previous run still going skips
 * instead of repeating its Vexa requests.
 */
const notetakerDue = everyInterval(2 * 60_000);
const refreshNotetakerOnce = singleFlight(
  () => refreshLiveSessions({ admin: supabaseAdmin() }),
  null,
  // Far longer than ten 15 s Vexa calls plus the notes: only a hung run.
  { staleAfterMs: 10 * 60_000 }
);

function scheduleNotetakerRefresh() {
  try {
    if (!notetakerDue()) return;
    after(async () => {
      try {
        const summary = await refreshNotetakerOnce();
        if (summary && summary.checked > 0) {
          console.log('[automations-cron] note taker', summary);
        }
      } catch (err) {
        console.error(
          '[automations-cron] note taker refresh failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the note taker refresh:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Composer attachments that were uploaded to chat-media but never sent
 * (migration 155's chat_media_staged_orphans: staged objects older than
 * 30 days that no message, template or broadcast header references) are
 * removed with the service role. At most once a day per process, inside
 * after(), at most 500 per run; failures are only logged: the next run
 * retries whatever is left. Daily, not hourly: the listing reads every
 * message's media_url (no index serves that LIKE), and at a 30-day age
 * a daily pass loses nothing.
 */
const stagedMediaSweepDue = everyInterval(24 * 60 * 60_000);

function scheduleStagedMediaSweep() {
  try {
    if (!stagedMediaSweepDue()) return;
    after(async () => {
      try {
        const summary = await runStagedMediaSweep(supabaseAdmin());
        if (summary.failed.length > 0) {
          console.error(
            `[automations-cron] staged media sweep left ${summary.failed.length} of ${summary.found} file(s):`,
            summary.failed
          );
        } else if (summary.found > 0) {
          console.log(
            '[automations-cron] staged media sweep removed',
            summary.deleted
          );
        }
      } catch (err) {
        console.error(
          '[automations-cron] staged media sweep failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the staged media sweep:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The case file reviewer (migration 225): up to 20 due cases a minute,
 * each drafted and settled. Only workspaces that switched it on ever
 * queue a case. Once a minute per process, inside after(); a failure is
 * only logged and the queue retries.
 */
const caseReviewDue = everyInterval(60_000);

function scheduleCaseReview() {
  try {
    if (!caseReviewDue()) return;
    after(async () => {
      try {
        const admin = supabaseAdmin();
        const out = await runCaseReviewTick({
          db: admin,
          storage: admin.storage,
        });
        if (out.claimed > 0) console.log('[automations-cron] case review', out);
      } catch (err) {
        console.error(
          '[automations-cron] case review failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the case review:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Customer document reading (migration 386): up to five due readings a
 * minute, each read (text layer or Tesseract, then Jev, then AI vision or
 * an enhanced copy where the workspace allows) and settled. Only
 * workspaces that switched it on ever queue one. Once a minute per
 * process, inside after(), with its own 45 s deadline; a failure is only
 * logged and the lease returns the rest to the queue.
 */
const docReadingDue = everyInterval(60_000);
// A read in progress at the 45 s deadline can run on, and Tesseract is
// CPU-heavy: a second tick must not start beside it. A skipped call is null.
const docReadingOnce = singleFlight(() => runDocReadingTickNow(), null, {
  staleAfterMs: 5 * 60_000,
});

function scheduleDocReading() {
  try {
    if (!docReadingDue()) return;
    after(async () => {
      try {
        const out = await docReadingOnce();
        if (out && out.claimed > 0)
          console.log('[automations-cron] document reading', out);
      } catch (err) {
        console.error(
          '[automations-cron] document reading failed:',
          err instanceof Error ? err.name : 'error'
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule document reading:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Automatic AI reviews of new agents' calls (migration 413): the calls due
 * in each workspace that switched them on. Every five minutes per process,
 * inside after(); no call is started once a run is ten minutes old.
 */
const agentCallReviewsDue = everyInterval(5 * 60_000);
// One long call can take most of half an hour to write down, and the
// speech service works on our own processors: no second run beside it. A
// claim is held for 45 minutes, so a run stuck for longer has lost its call.
const agentCallReviewsOnce = singleFlight(() => runAutoReviewsNow(), null, {
  staleAfterMs: 45 * 60_000,
});

function scheduleAgentCallReviews() {
  try {
    if (!agentCallReviewsDue()) return;
    after(async () => {
      try {
        const out = await agentCallReviewsOnce();
        if (
          out &&
          (out.done + out.skipped + out.failed > 0 || out.paused.length > 0)
        )
          console.log('[automations-cron] agent call reviews', out);
      } catch (err) {
        console.error(
          '[automations-cron] agent call reviews failed:',
          err instanceof Error ? err.name : 'error'
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the agent call reviews:',
      err instanceof Error ? err.name : 'error'
    );
  }
}

/**
 * PDPL retention (migration 223): each workspace's own policy, a dry run
 * until the workspace applies it. Once a day per process, inside after(),
 * in slices within a time budget: what is left goes on at the next tick,
 * and a failure is tried again instead of spending the day (282).
 */
const retention = retentionRunner();

function scheduleRetentionSweep() {
  try {
    if (!retention.due()) return;
    after(async () => {
      try {
        await retention.run(supabaseAdmin());
      } catch (err) {
        console.error(
          '[automations-cron] retention sweep failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the retention sweep:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Module 017a's edge stores (migration 084: replay claims, rate-limit
 * windows, lockouts) only grow; `edge_purge()` deletes what has expired.
 * At most once per 15 minutes per process, inside after(), and a failure
 * is only logged: an unpurged row is dead weight, never a wrong answer.
 */
const edgePurgeDue = everyInterval(15 * 60_000);

function scheduleEdgePurge() {
  try {
    if (!edgePurgeDue()) return;
    after(async () => {
      try {
        const { error } = await supabaseAdmin().rpc('edge_purge');
        if (error) throw new Error(error.message);
      } catch (err) {
        console.error(
          '[automations-cron] edge purge failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the edge purge:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The journey bot's tick (migration 086): due timers and due outbox
 * items. `GET /api/journeys/cron` is its own endpoint; this runs it at
 * most once a minute per process, inside after(), so an install that
 * pings only this cron is covered. A failure is only logged.
 */
const journeyTickDue = everyInterval(60_000);

function scheduleJourneyTick() {
  try {
    if (!journeyTickDue()) return;
    after(async () => {
      try {
        await runJourneyTick({ db: supabaseAdmin() });
      } catch (err) {
        console.error(
          '[automations-cron] journey tick failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the journey tick:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Time-based automations (migration 344): each due schedule occurrence
 * runs once per chat at the automation's chat tag. It has no endpoint of
 * its own; this runs it at most once a minute per process, inside
 * after(). The claim rows make a repeated or overlapping pass harmless.
 * A failure is only logged.
 */
const timeBasedDue = everyInterval(60_000);

function scheduleTimeBasedAutomations() {
  try {
    if (!timeBasedDue()) return;
    after(async () => {
      try {
        await runTimeBasedAutomations();
      } catch (err) {
        console.error(
          '[automations-cron] time-based automations failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule time-based automations:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Old time-based claims (migration 344): a claim only matters for the
 * hour its occurrence is due, so rows past 7 days are history. Up to
 * PURGE_LIMIT of the oldest go each hour, by the created_at index; a
 * failure is only logged.
 */
const timeRunsPurgeDue = everyInterval(60 * 60_000);
const TIME_RUNS_KEEP_MS = 7 * 24 * 60 * 60_000;
const TIME_RUNS_PURGE_LIMIT = 5_000;

async function purgeTimeBasedRuns() {
  const db = supabaseAdmin();
  const cutoff = new Date(Date.now() - TIME_RUNS_KEEP_MS).toISOString();
  // PostgREST has no bounded delete: find the created_at of the last row
  // this run may take, then delete up to and including it.
  const { data, error } = await db
    .from('automation_time_runs')
    .select('created_at')
    .lt('created_at', cutoff)
    .order('created_at', { ascending: true })
    .range(TIME_RUNS_PURGE_LIMIT - 1, TIME_RUNS_PURGE_LIMIT - 1);
  if (error) throw new Error(error.message);
  const edge = (data as { created_at: string }[] | null)?.[0]?.created_at;
  const del = db.from('automation_time_runs').delete();
  const { error: delErr } = edge
    ? await del.lte('created_at', edge)
    : await del.lt('created_at', cutoff);
  if (delErr) throw new Error(delErr.message);
}

function scheduleTimeRunsPurge() {
  try {
    if (!timeRunsPurgeDue()) return;
    after(async () => {
      try {
        await purgeTimeBasedRuns();
      } catch (err) {
        console.error(
          '[automations-cron] time-based claim purge failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule time-based claim purge:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The send guard's decision log (migration 360) gets one row per guarded
 * send, watch mode included; rows past 90 days go (migration 370's
 * send_protection_decisions_purge, the only DELETE the append-only
 * trigger lets through). Once a day per process, inside after(), in
 * batches of the oldest SEND_PROTECTION_PURGE_LIMIT until a batch comes
 * back short or the time budget is spent; whatever is left goes in the
 * next run. A failure is only logged.
 */
const sendProtectionPurgeDue = everyInterval(24 * 60 * 60_000);
const SEND_PROTECTION_KEEP_DAYS = 90;
const SEND_PROTECTION_PURGE_LIMIT = 5_000;
const SEND_PROTECTION_PURGE_BUDGET_MS = 20_000;

async function purgeSendProtectionDecisions(): Promise<number> {
  const db = supabaseAdmin();
  const started = Date.now();
  const before = new Date(
    started - SEND_PROTECTION_KEEP_DAYS * 24 * 60 * 60_000
  ).toISOString();
  let total = 0;
  for (;;) {
    const { data, error } = await db.rpc('send_protection_decisions_purge', {
      p_before: before,
      p_limit: SEND_PROTECTION_PURGE_LIMIT,
    });
    if (error) throw new Error(error.message);
    const deleted = typeof data === 'number' ? data : 0;
    total += deleted;
    if (deleted < SEND_PROTECTION_PURGE_LIMIT) return total;
    if (Date.now() - started >= SEND_PROTECTION_PURGE_BUDGET_MS) return total;
  }
}

function scheduleSendProtectionPurge() {
  try {
    if (!sendProtectionPurgeDue()) return;
    after(async () => {
      try {
        const deleted = await purgeSendProtectionDecisions();
        if (deleted > 0) {
          console.log(
            '[automations-cron] send protection purge removed',
            deleted
          );
        }
      } catch (err) {
        console.error(
          '[automations-cron] send protection purge failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the send protection purge:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The deal-room reconcile (module 014c, migration 088): rooms still
 * `creating` after 2 minutes. `GET /api/deal-rooms/cron` is its own
 * endpoint; this runs it at most every 2 minutes per process, inside
 * after(), so an install that pings only this cron is covered. A
 * failure is only logged.
 */
const dealRoomReconcileDue = everyInterval(2 * 60_000);

function scheduleDealRoomReconcile() {
  try {
    if (!dealRoomReconcileDue()) return;
    after(async () => {
      try {
        await reconcileCreatingRooms(supabaseAdmin());
      } catch (err) {
        console.error(
          '[automations-cron] deal room reconcile failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the deal room reconcile:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Submission groups (module 018a, migration 115): stale pending sends
 * settled failed, pending WhatsApp group creates finished and failed or
 * deferred closes retried, at most every 2 minutes per process, inside
 * after(). runSubmissionGroupsCron never throws; a failure is only logged.
 */
const submissionGroupsDue = everyInterval(2 * 60_000);

function scheduleSubmissionGroups() {
  try {
    if (!submissionGroupsDue()) return;
    after(async () => {
      try {
        const r = await runSubmissionGroupsCron(supabaseAdmin());
        if (r.errors.length > 0) {
          console.error('[automations-cron] submission groups:', r.errors);
        }
        if (r.fromOwnPhones > 0) {
          console.log(
            "[automations-cron] submission groups: messages from staff's phones:",
            r.fromOwnPhones
          );
        }
      } catch (err) {
        console.error(
          '[automations-cron] submission groups failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule submission groups:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Cases (module 018c, migrations 122-124): the SLA job (case_sla_evaluate
 * once per case with work, each its own transaction, so no case write
 * waits behind a sweep of every case) and the group-end sweeper
 * (final-stage cases whose submission-group end never completed, each
 * ended through its own account's service), each at most every 5 minutes
 * per process, inside after(). Neither starts a case after 20 s. A failure
 * is only logged (an SLA case by its id only). The case rules sweep
 * (migration 187: no_activity and sla_overdue rules) runs in the SLA step,
 * right after the evaluation; its failure is only logged too.
 */
const caseSlaDue = everyInterval(5 * 60_000);
const caseGroupEndDue = everyInterval(5 * 60_000);
const CASE_GROUP_END_DEADLINE_MS = 20_000;
const CASE_SLA_DEADLINE_MS = 20_000;

function scheduleCaseSla() {
  try {
    if (!caseSlaDue()) return;
    after(async () => {
      try {
        const r = await evaluateCaseSla({
          store: caseSlaStore(),
          deadlineMs: CASE_SLA_DEADLINE_MS,
        });
        if (r.errors.length > 0) {
          console.error('[automations-cron] case SLA failed for:', r.errors);
        }
      } catch (err) {
        console.error(
          '[automations-cron] case SLA failed:',
          err instanceof Error ? err.message : err
        );
      }
      // Case rules (migration 187): after the SLA evaluation, so
      // sla_overdue sees fresh timer states. Runs even when the SLA job
      // failed. runCaseRulesSweep never throws; the catch is a backstop.
      try {
        await runCaseRulesSweep({ admin: supabaseAdmin() });
      } catch (err) {
        console.error(
          '[automations-cron] case rules sweep failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the case SLA job:',
      err instanceof Error ? err.message : err
    );
  }
}

function scheduleCaseGroupEnds() {
  try {
    if (!caseGroupEndDue()) return;
    after(async () => {
      try {
        const r = await sweepCaseGroupEnds({
          store: caseStore(),
          storeFor: caseStore,
          deadlineMs: CASE_GROUP_END_DEADLINE_MS,
        });
        const errors = r.results.filter((x) => x.reason === 'ERROR');
        if (errors.length > 0) {
          console.error(
            '[automations-cron] case group ends:',
            errors.map((x) => x.caseId)
          );
        }
      } catch (err) {
        console.error(
          '[automations-cron] case group ends failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the case group ends:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * CRM memory (module 019b, migration 129): memories past their expiry
 * are removed (memory_expire_due, every account) once a day per process,
 * inside after(). A failure is only logged.
 */
const memoryExpiryDue = everyInterval(24 * 60 * 60_000);

function scheduleMemoryExpiry() {
  try {
    if (!memoryExpiryDue()) return;
    after(async () => {
      try {
        await memoryStore().expireDue(null);
      } catch (err) {
        console.error(
          '[automations-cron] memory expiry failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the memory expiry:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Knowledge-gap topics (migration 152): every account with enough
 * unanswered bot questions has its topics regrouped and re-judged once
 * a day per process, inside after(). A failure is only logged.
 */
const kbGapRecomputeDue = everyInterval(24 * 60 * 60_000);

function scheduleKbGapRecompute() {
  try {
    if (!kbGapRecomputeDue()) return;
    after(async () => {
      try {
        await runKbGapRecomputePass();
      } catch (err) {
        console.error(
          '[automations-cron] knowledge-gap recompute failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the knowledge-gap recompute:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Learn from team answers (migration 290): workspaces that switched it on
 * get learned knowledge-base DRAFTS from their open gap topics, at most
 * once a week each, a failed run again within the hour (kb_learn_claim_run
 * stamps it first). Checked hourly inside after(); runKbLearning never
 * throws and starts no new work after its own budget.
 */
const kbLearningDue = everyInterval(60 * 60_000);

function scheduleKbLearning() {
  try {
    if (!kbLearningDue()) return;
    after(async () => {
      try {
        await runKbLearning();
      } catch (err) {
        console.error(
          '[automations-cron] knowledge-base learning failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule knowledge-base learning:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Brain chat tests (migration 384): a few queued test cases are played
 * through the bot and judged, at most once a minute per process inside
 * after(). The run is leased, so overlapping processes never run one
 * case twice on purpose; a failure is only logged and the next pass
 * resumes the run from its stored results.
 */
const brainTestsDue = everyInterval(60_000);

function scheduleBrainTests() {
  try {
    if (!brainTestsDue()) return;
    after(async () => {
      try {
        const summary = await runBrainTestsTick();
        if (summary.processed > 0 || summary.finished) {
          console.log('[automations-cron] brain tests:', summary);
        }
      } catch (err) {
        console.error(
          '[automations-cron] brain tests failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the brain tests:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * A customer's attachment that arrived without its file (the gateway had
 * none when arrival asked) is asked for again: Whapi messages of the last
 * day that still have no file. A pass runs at most once per 5 minutes per
 * process, inside after(); each message is tried at gaps that grow with
 * its age (`retryGapMs`). What is found is stored and filed as arrival
 * would have; a file the gateway never gets stays missing, and the bubble
 * tells staff to ask for it again. A failure is only logged: the next
 * pass tries again. Our row ids only in the log line.
 */
const inboundMediaRetryDue = everyInterval(5 * 60_000);

function scheduleInboundMediaRetry() {
  try {
    if (!inboundMediaRetryDue()) return;
    after(async () => {
      try {
        const summary = await runInboundMediaRetry(supabaseAdmin());
        if (summary.tried > 0) {
          console.log(
            `[automations-cron] inbound media retry stored ${summary.stored} of ${summary.tried}:`,
            summary.results.map((r) => `${r.rowId} ${r.outcome}`)
          );
        }
      } catch (err) {
        console.error(
          '[automations-cron] inbound media retry failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the inbound media retry:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Inbound WhatsApp queue (migration 264): the events a webhook recorded
 * and did not finish are retried, the dead ones ring their admins, and
 * done rows are purged, at most once a minute per process inside after().
 * A failure is only logged.
 */
const webhookInboxDue = everyInterval(60_000);

function scheduleWebhookInbox() {
  try {
    if (!webhookInboxDue()) return;
    after(async () => {
      try {
        await runInboundQueueTick();
      } catch (err) {
        console.error(
          '[automations-cron] inbound queue failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the inbound queue:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Outbound webhook outbox (migration 134): the events SQL enqueued
 * (case.stage_changed, submission_group.*, …) are claimed and sent at
 * most once a minute per process, and delivered rows older than 7 days
 * are purged once a day, both inside after(). A failure is only logged.
 * The daily purge also forgets the public API's message keys (305).
 */
const webhookOutboxDue = everyInterval(60_000);
const webhookOutboxPurgeDue = everyInterval(24 * 60 * 60_000);

function scheduleWebhookOutbox() {
  try {
    const drain = webhookOutboxDue();
    const purge = webhookOutboxPurgeDue();
    if (!drain && !purge) return;
    after(async () => {
      if (drain) {
        try {
          await drainWebhookOutbox(supabaseAdmin());
        } catch (err) {
          console.error(
            '[automations-cron] webhook outbox drain failed:',
            err instanceof Error ? err.message : err
          );
        }
      }
      if (purge) {
        try {
          await purgeWebhookOutbox(supabaseAdmin());
        } catch (err) {
          console.error(
            '[automations-cron] webhook outbox purge failed:',
            err instanceof Error ? err.message : err
          );
        }
        try {
          await purgeMessageKeys(supabaseAdmin());
        } catch (err) {
          console.error(
            '[automations-cron] message key purge failed:',
            err instanceof Error ? err.message : err
          );
        }
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the webhook outbox:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The phone system's work (recordings, call-backs, event retries,
 * purge; GET /api/pbx/cron) rides along at most once a minute per
 * process, inside after(). It stops starting work after 45 s, and a
 * failure is only logged.
 */
const pbxCronDue = everyInterval(60_000);

function schedulePbxCron() {
  try {
    if (!pbxCronDue()) return;
    after(async () => {
      try {
        const summary = await runPbxCron({ db: supabaseAdmin() });
        if (Object.keys(summary.errors).length > 0) {
          console.error('[automations-cron] pbx:', summary.errors);
        }
      } catch (err) {
        console.error(
          '[automations-cron] pbx run failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the pbx run:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Web push (docs/push.md) rides along at most once a minute per process,
 * inside after(): one dispatch pass over the outbox, then push_purge()
 * trims old rows. It is the fallback for the delivery loop that
 * instrumentation.ts starts in a production server, so an install whose
 * loop is not running still delivers within a minute or so. The outbox
 * claim is a lease, so a pass overlapping the loop sends nothing twice.
 * dispatchPush never throws and does nothing without VAPID keys.
 */
const pushDue = everyInterval(60_000);

function schedulePushDispatch() {
  try {
    if (!pushDue()) return;
    after(async () => {
      try {
        const admin = supabaseAdmin();
        const summary = await dispatchPush(admin);
        if (summary.failed > 0) {
          console.error('[automations-cron] push:', summary);
        }
        const { error } = await admin.rpc('push_purge');
        if (error) {
          console.error('[automations-cron] push purge failed:', error.message);
        }
      } catch (err) {
        console.error(
          '[automations-cron] push run failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the push run:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Calendar reminders (migration 108) ride along at most once a minute
 * per process, inside after(): the SQL sweep rings one-off events,
 * meetings and tasks; recurring series are expanded in TS. A failure is
 * only logged, and one half failing still runs the other.
 */
const calendarDue = everyInterval(60_000);

function scheduleCalendarReminders() {
  try {
    if (!calendarDue()) return;
    after(async () => {
      try {
        const admin = supabaseAdmin();
        const { error } = await admin.rpc('calendar_reminder_sweep', {
          p_now: new Date().toISOString(),
        });
        if (error) {
          console.error('[calendar] reminder sweep failed', error.message);
        }
        await runRecurringReminders(admin);
      } catch (err) {
        console.error('[calendar] reminder sweep failed', err);
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the calendar reminders:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Assistant safety (module 019a, migration 120): pending and confirmed
 * actions past their expiry are marked expired once a minute, and the
 * rate-limit events older than two of their windows are pruned once an
 * hour, per process, inside after(). Both only tidy up: the SQL checks
 * expiry and the window on every call, so a missed run is never a wrong
 * answer. A failure is only logged.
 */
const assistSweepDue = everyInterval(60_000);
const assistPruneDue = everyInterval(60 * 60_000);

function scheduleAssistHousekeeping() {
  try {
    const sweep = assistSweepDue();
    const prune = assistPruneDue();
    if (!sweep && !prune) return;
    after(async () => {
      const admin = supabaseAdmin();
      if (sweep) {
        try {
          await new ConfirmationGate(admin).sweep();
        } catch (err) {
          console.error(
            '[automations-cron] assist pending sweep failed:',
            err instanceof Error ? err.message : err
          );
        }
      }
      if (prune) {
        try {
          await new RateLimiter(admin).prune();
        } catch (err) {
          console.error(
            '[automations-cron] assist rate prune failed:',
            err instanceof Error ? err.message : err
          );
        }
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the assist housekeeping:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * WhatsApp history import housekeeping (400): stale imports failed, the
 * staged phone backups, key files and media zips of ended imports removed,
 * then customer media no history row names any more (a deleted contact's)
 * removed. Once an hour per process, inside after(); a failure is only
 * logged, and the next run picks up what is left.
 */
const waHistoryHousekeepingDue = everyInterval(60 * 60_000);

function scheduleWaHistoryHousekeeping() {
  try {
    if (!waHistoryHousekeepingDue()) return;
    after(async () => {
      try {
        const out = await runWaHistoryHousekeeping(supabaseAdmin());
        const left = [
          ...(out.staging?.failed ?? []),
          ...(out.orphans?.failed ?? []),
        ];
        if (Object.keys(out.errors).length > 0 || left.length > 0) {
          console.error(
            '[automations-cron] WhatsApp history housekeeping:',
            out.errors,
            `${left.length} object(s) left`
          );
        }
      } catch (err) {
        console.error(
          '[automations-cron] WhatsApp history housekeeping failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the WhatsApp history housekeeping:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Reconnect reminders (391): a personal WhatsApp number still down at
 * 10:00 / 15:00 rings its holder once per slot. Every 5 minutes is plenty:
 * a slot stays open until the next one, and the claim row (not this gate)
 * keeps it to one bell per slot. Never throws; a failure is only logged.
 */
const reconnectRemindersDue = everyInterval(5 * 60_000);

function scheduleReconnectReminders() {
  try {
    if (!reconnectRemindersDue()) return;
    after(async () => {
      try {
        const out = await runReconnectReminders(supabaseAdmin());
        if (out.sent > 0 || out.failed > 0) {
          console.log('[automations-cron] reconnect reminders:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] reconnect reminders failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the reconnect reminders:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Staff alerts (415): a rule's warnings to staff members' personal numbers
 * at its check time. Every minute, so a 10:30 check sends at 10:30; the
 * SQL queues each rule once per day and claims each send once (this gate
 * only spares idle ticks). Never throws; a failure is only logged.
 */
const staffAlertsDue = everyInterval(60_000);
// One run at a time: a slow gateway can stretch a run of 20 sends past a
// minute, and a second run beside it would break the gap between two
// sends on one number. Stale after 10 minutes, when 415 fails a claimed
// send that has no outcome yet ('interrupted').
const staffAlertsOnce = singleFlight(
  () => runStaffAlerts(supabaseAdmin()),
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleStaffAlerts() {
  try {
    if (!staffAlertsDue()) return;
    after(async () => {
      try {
        const out = await staffAlertsOnce();
        if (
          out &&
          (out.queued > 0 ||
            out.sent > 0 ||
            out.failed > 0 ||
            out.skipped > 0 ||
            out.retried > 0)
        ) {
          console.log('[automations-cron] staff alerts:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] staff alerts failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the staff alerts:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Cases that stay in To submit (438): the day's WhatsApp summaries to the
 * banks' coordinators and the chosen people. Like the staff alerts: every
 * minute, one run at a time, and the SQL sends each person one a day.
 */
const toSubmitDue = everyInterval(60_000);
const toSubmitOnce = singleFlight(
  () => runToSubmitAlerts(supabaseAdmin()),
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleToSubmitAlerts() {
  try {
    if (!toSubmitDue()) return;
    after(async () => {
      try {
        const out = await toSubmitOnce();
        if (out && (out.sent > 0 || out.failed > 0)) {
          console.log('[automations-cron] to-submit summaries:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] to-submit summaries failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the to-submit summaries:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The morning brief (453): every staff member's brief at the workspace's
 * send time. Every minute, one run at a time; the SQL decides whose turn
 * it is. Off until an admin switches it on. The same run hands chats
 * over and sends holding replies (458), each behind its own switch.
 */
const morningBriefDue = everyInterval(60_000);
const morningBriefOnce = singleFlight(
  () => runMorningBriefs(supabaseAdmin()),
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleMorningBriefs() {
  try {
    if (!morningBriefDue()) return;
    after(async () => {
      try {
        const out = await morningBriefOnce();
        if (
          out &&
          (out.built > 0 ||
            out.failed > 0 ||
            out.leadersSent > 0 ||
            out.leadersFailed > 0 ||
            out.eveningSent > 0 ||
            out.eveningFailed > 0 ||
            out.mentionBells > 0 ||
            out.meetingBells > 0 ||
            out.remindersMoved > 0 ||
            out.chatsHanded > 0 ||
            out.holdingSent > 0 ||
            out.holdingFailed > 0)
        ) {
          console.log('[automations-cron] morning briefs:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] morning briefs failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the morning briefs:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Approved cases that are not funded yet (451): the reminder to the person
 * responsible. Like the To submit summaries: every minute, one run at a
 * time, and the SQL decides whose turn it is. Off until an admin switches
 * it on.
 */
const unfundedStaffDue = everyInterval(60_000);
const unfundedStaffOnce = singleFlight(
  () => runUnfundedStaff(supabaseAdmin()),
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleUnfundedStaff() {
  try {
    if (!unfundedStaffDue()) return;
    after(async () => {
      try {
        const out = await unfundedStaffOnce();
        if (out && (out.sent > 0 || out.failed > 0)) {
          console.log('[automations-cron] funding reminders:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] funding reminders failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the funding reminders:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The weekly message to the customer of such a case (451), five seconds
 * apart. A switch of its own, off as well.
 */
const fundingMessagesDue = everyInterval(60_000);
const fundingMessagesOnce = singleFlight(
  () => runFundingMessages(supabaseAdmin()),
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleFundingMessages() {
  try {
    if (!fundingMessagesDue()) return;
    after(async () => {
      try {
        const out = await fundingMessagesOnce();
        if (out && (out.sent > 0 || out.held > 0 || out.failed > 0)) {
          console.log('[automations-cron] funding messages:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] funding messages failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the funding messages:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Change checker (427): rule checks on case stage moves and filed case
 * documents of the last 48 hours; a problem rings the maker and their
 * checker once (the finding's UNIQUE is the claim, not this gate), and
 * open findings that have cleared are resolved. Every 5 minutes per
 * process, one run at a time (an overlapping run would only repeat the
 * reads). The runner never throws; a failure here is only logged.
 */
const changeChecksDue = everyInterval(5 * 60_000);
const changeChecksOnce = singleFlight(
  () => runChangeChecks(supabaseAdmin()),
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleChangeChecks() {
  try {
    if (!changeChecksDue()) return;
    after(async () => {
      try {
        const out = await changeChecksOnce();
        if (out && (out.found > 0 || out.resolved > 0 || out.failed > 0)) {
          console.log('[automations-cron] change checks:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] change checks failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the change checks:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Case agents (431, 433; agent work phases 2 and 3a): the missing_docs
 * and sla_risk agents read open findings and SLA timers at risk and only
 * PROPOSE internal case tasks, and bank_pack reads Review cases ready to
 * build and only PROPOSES building their case file (never sent
 * anywhere), each for a person to approve. The same run carries the
 * deal room summary agent (436, its own block): rooms with enough new
 * group messages get one proposed summary into their Team notes; no AI
 * is called until a room manager approves. Every 5 minutes per
 * process, one run at a time (an overlapping run would plan the same
 * proposals: the de-duplication reads what is already proposed). The
 * runner never throws; a failure here is only logged.
 */
const caseAgentsDue = everyInterval(5 * 60_000);
const caseAgentsOnce = singleFlight(
  () => runCaseAgents(supabaseAdmin()),
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleCaseAgents() {
  try {
    if (!caseAgentsDue()) return;
    after(async () => {
      try {
        const out = await caseAgentsOnce();
        if (out && (out.proposed > 0 || out.refused > 0 || out.failed > 0)) {
          console.log('[automations-cron] case agents:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] case agents failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the case agents:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Owner drafts (432): in a chat a person owns, a customer who has waited
 * the account's set time unanswered gets an AI DRAFT for that person to
 * send, edit or discard; nothing is sent. Every minute per process, one
 * run at a time (an overlapping run would draft the same chat twice:
 * the one-event-per-waiting-period mark lands only after the model
 * call). The runner never throws; a failure here is only logged.
 */
const ownerDraftsDue = everyInterval(60_000);
const ownerDraftsOnce = singleFlight(
  () => runOwnerDrafts(supabaseAdmin()),
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleOwnerDrafts() {
  try {
    if (!ownerDraftsDue()) return;
    after(async () => {
      try {
        const out = await ownerDraftsOnce();
        if (out && (out.drafted > 0 || out.skipped > 0 || out.failed > 0)) {
          console.log('[automations-cron] owner drafts:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] owner drafts failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the owner drafts:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Agent work (428): proposals still waiting at their expiry become
 * 'expired', at most once per 5 minutes per process, inside after().
 * Only a tidy-up: agent_proposal_decide refuses an expired proposal on
 * its own, so a missed sweep is never a wrong answer. A failure is only
 * logged.
 */
const agentProposalExpiryDue = everyInterval(5 * 60_000);

function scheduleAgentProposalExpiry() {
  try {
    if (!agentProposalExpiryDue()) return;
    after(async () => {
      try {
        const n = await expireProposals(supabaseAdmin());
        if (n > 0)
          console.log('[automations-cron] agent proposals expired or lost:', n);
      } catch (err) {
        console.error(
          '[automations-cron] agent proposal expiry failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the agent proposal expiry:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Withdrawal agents and the 9 o'clock follow-up (429): every minute, one
 * run at a time. The agents write questions; the follow-up claims each
 * workspace once a day after its run time (Dubai); the notifier sends each
 * new question once to its person's WhatsApp. Never throws; a failure is
 * only logged, per part, so one part's failure never stops the others.
 */
const withdrawalsDue = everyInterval(60_000);
const withdrawalsOnce = singleFlight(
  async () => {
    const admin = supabaseAdmin();
    const parts: Record<string, unknown> = {};
    for (const [name, run] of [
      ['agents', () => runWithdrawalAgents(admin)],
      ['followups', () => runDailyFollowups(admin)],
      ['notify', () => runQuestionNotifications(admin)],
    ] as const) {
      try {
        parts[name] = await run();
      } catch (err) {
        console.error(
          `[automations-cron] withdrawals ${name} failed:`,
          err instanceof Error ? err.message : err
        );
      }
    }
    return parts;
  },
  null,
  { staleAfterMs: 10 * 60_000 }
);

function scheduleWithdrawals() {
  try {
    if (!withdrawalsDue()) return;
    after(async () => {
      try {
        await withdrawalsOnce();
      } catch (err) {
        console.error(
          '[automations-cron] withdrawals failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the withdrawals:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The personal-number history import (one slice per tick) rides along at
 * most once a minute per process, inside after(). The slice stops taking
 * chats after 40 s, which fits the 45 s the other long jobs (PBX) allow
 * themselves; this route sets no maxDuration, and its after() callbacks run
 * side by side. The tick never throws; a failure is only logged.
 */
const personalImportDue = everyInterval(60_000);

async function runPersonalHistoryImport() {
  try {
    await runPersonalHistoryImportTick(supabaseAdmin(), {
      budgetMs: 40_000,
    });
  } catch (err) {
    console.error(
      '[automations-cron] personal history import failed:',
      err instanceof Error ? err.message : err
    );
  }
}

async function runPersonalGroupImport() {
  try {
    await runPersonalGroupImportTick(supabaseAdmin(), {
      budgetMs: 40_000,
    });
  } catch (err) {
    console.error(
      '[automations-cron] personal group import failed:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Both imports read personal numbers' gateway sessions, so their ticks
 * run one after the other inside one after() (191 first), and the group
 * import skips a number whose 191 job is still open (claim, 389).
 */
function schedulePersonalImports() {
  try {
    if (!personalImportDue()) return;
    after(async () => {
      await runPersonalHistoryImport();
      await runPersonalGroupImport();
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the personal history import:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The messages customers wrote while a number was down (471): one number a
 * tick, one run at a time. It begins nothing after 45 s; a chat with many
 * files can take a minute more.
 */
const missedMessagesDue = everyInterval(60_000);
const missedMessagesOnce = singleFlight(() => runMissedMessages(), null, {
  staleAfterMs: 10 * 60_000,
});

function scheduleMissedMessages() {
  try {
    if (!missedMessagesDue()) return;
    after(async () => {
      try {
        const out = await missedMessagesOnce();
        if (out && (out.messages > 0 || out.groupMessages > 0 || out.outcome)) {
          console.log('[automations-cron] missed messages:', out);
        }
      } catch (err) {
        console.error(
          '[automations-cron] missed messages failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the missed messages:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The HR rule sweep (migration 200) files reply-overdue and no-activity
 * tasks for every account, and expires stale recruiter-agent drafts
 * (202). At most once per 5 minutes per process,
 * inside after(); the SQL dedupes on the event, so an overlapping run
 * creates nothing. runHrSweep never throws; a failure is only logged.
 */
const hrSweepDue = everyInterval(5 * 60_000);

/**
 * Desk tray escalation (migration 230): a WhatsApp document left in the
 * tray past its workspace's delay becomes one follow-up task for the duty
 * owner. At most once per 5 minutes per process, inside after();
 * deduped per tray item. runDeskTrayEscalation never throws.
 */
const deskTrayDue = everyInterval(5 * 60_000);
const deskDocTasksDue = everyInterval(60 * 60_000);

/**
 * Desk reminder digests (migration 234): queue today's, claim what may go
 * now (quiet hours, opt-out and the daily cap are SQL's), send each once.
 * Off until a workspace switches it on. Every 5 minutes per process,
 * inside after(); runDeskDigests never throws.
 */
const deskDigestDue = everyInterval(5 * 60_000);

/**
 * Jev on desk uploads (migration 367): the uploads 367 lists as due
 * (switched-on workspaces only; tried at most 3 times) are judged, the
 * answers stored; in shadow nobody sees them. At most every 2 minutes per
 * process, inside after(); runDeskJudgments never throws and does nothing
 * without a TypeSafe layer.
 */
const deskJudgeDue = everyInterval(2 * 60_000);
// The precision check (Strong below target -> switched off, lead told):
// daily, over a rolling 7 days.
const deskJudgeDemoteDue = everyInterval(24 * 60 * 60_000);

function scheduleDeskJudgments() {
  try {
    if (!deskJudgeDue()) return;
    after(async () => {
      const summary = await runDeskJudgments(supabaseAdmin());
      if (summary && (summary.recorded > 0 || summary.failed > 0)) {
        console.log('[automations-cron] desk judgments:', summary);
      }
      // J9 on files filed straight onto a case (394).
      const rescans = await runDeskFileRescans(supabaseAdmin());
      if (rescans && (rescans.recorded > 0 || rescans.failed > 0)) {
        console.log('[automations-cron] desk re-scan checks:', rescans);
      }
      if (deskJudgeDemoteDue()) {
        const demoted = await runDeskJudgeDemotions(supabaseAdmin());
        if (demoted && demoted.demoted > 0) {
          console.log('[automations-cron] desk judge demotions:', demoted);
        }
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule desk judgments:',
      err instanceof Error ? err.message : err
    );
  }
}

function scheduleDeskDigests() {
  try {
    if (!deskDigestDue()) return;
    after(async () => {
      const summary = await runDeskDigests(supabaseAdmin(), sendDeskDigest);
      if (
        summary &&
        (summary.sent > 0 || summary.failed > 0 || summary.unconfirmed > 0)
      ) {
        console.log('[automations-cron] desk digests:', summary);
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule desk digests:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Case CSAT rating requests (migration 246): queued by a trigger on stage
 * history; claim what may go now (send hours, opt-out, one per person a
 * day are SQL's) and send each once. Off until a workspace switches it
 * on. Every 5 minutes per process, inside after(); runCaseCsat never
 * throws.
 */
const caseCsatDue = everyInterval(5 * 60_000);

function scheduleCaseCsat() {
  try {
    if (!caseCsatDue()) return;
    after(async () => {
      const summary = await runCaseCsat(supabaseAdmin(), sendCaseCsat);
      if (summary && summary.claimed > 0) {
        console.log('[automations-cron] case csat:', summary);
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule case csat:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Group files whose processing threw (migration 372): up to ten due
 * retries per run, each through the inbound hook's own path, 5, 15 and
 * 40 minutes after the failure. Every minute per process (under a minute,
 * so a tick a little early is not skipped), inside after();
 * runGroupIntakeRetry never throws and stops starting re-runs after 30 s.
 */
const groupIntakeRetryDue = everyInterval(45_000);

function scheduleGroupIntakeRetry() {
  try {
    if (!groupIntakeRetryDue()) return;
    after(async () => {
      try {
        const summary = await runGroupIntakeRetry({ admin: supabaseAdmin() });
        if (summary.claimed > 0) {
          console.log('[automations-cron] desk group retries:', summary);
        }
      } catch (err) {
        console.error(
          '[automations-cron] desk group retries failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule desk group retries:',
      err instanceof Error ? err.message : err
    );
  }
}

function scheduleDeskTrayEscalation() {
  try {
    if (!deskTrayDue()) return;
    after(async () => {
      const summary = await runDeskTrayEscalation(supabaseAdmin());
      if (summary && (summary.escalated > 0 || summary.failed > 0)) {
        console.log('[automations-cron] desk tray escalation:', summary);
      }
      // Expiring and replaced documents (migration 233), at most hourly.
      if (deskDocTasksDue()) {
        const docs = await runDeskDocTasks(supabaseAdmin());
        if (docs && (docs.escalated > 0 || docs.failed > 0)) {
          console.log('[automations-cron] desk document tasks:', docs);
        }
      }
      // Sorting-queue age alerts (migration 232) ride the same pass.
      const queue = await runDeskQueueAlerts(supabaseAdmin());
      if (queue && (queue.escalated > 0 || queue.failed > 0)) {
        console.log('[automations-cron] desk queue alerts:', queue);
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the desk tray escalation:',
      err instanceof Error ? err.message : err
    );
  }
}

function scheduleHrSweep() {
  try {
    if (!hrSweepDue()) return;
    after(async () => {
      const summary = await runHrSweep();
      if (summary && (summary.created > 0 || summary.expired > 0)) {
        console.log('[automations-cron] hr sweep:', summary);
      }
      // The automated-message nudges ride the same 5-minute pass; they
      // run even when the sweep failed, and never throw.
      const nudges = await runHrAutomsgNudges();
      if (nudges) {
        console.log('[automations-cron] hr automsg nudges queued:', nudges);
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the hr sweep:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The HR automated-message drain (migration 203): settles stuck rows,
 * expires stale ones and sends the due ones. At most once a minute per
 * process, inside after(). runHrAutomsgDrain never throws; a failure is
 * only logged and the next pass picks the work up.
 */
const hrAutomsgDue = everyInterval(60_000);

function scheduleHrAutomsgDrain() {
  try {
    if (!hrAutomsgDue()) return;
    after(async () => {
      try {
        const summary = await runHrAutomsgDrain();
        if (
          summary &&
          (summary.reviewed > 0 ||
            summary.expired > 0 ||
            Object.keys(summary.outcomes).length > 0)
        ) {
          console.log('[automations-cron] hr automsg drain:', summary);
        }
      } catch (err) {
        console.error(
          '[automations-cron] hr automsg drain failed:',
          err instanceof Error ? err.message : err
        );
      }
    });
  } catch (err) {
    console.error(
      '[automations-cron] could not schedule the hr automsg drain:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Drain due `automation_pending_executions` rows. Meant to be hit
 * on a schedule (Vercel Cron / external pinger) — requires a shared
 * secret via the `x-cron-secret` header to match
 * `AUTOMATION_CRON_SECRET`.
 *
 * The claim step (status = 'running') serves as a simple lock so
 * overlapping invocations don't double-process rows. Best-effort
 * only; expensive SELECT ... FOR UPDATE is avoided in favor of a
 * two-step UPDATE-by-id.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  const supplied = request.headers.get('x-cron-secret') ?? '';
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Before the drain, which runs what any workspace's automations ask for.
  // Their after() work starts when this answers, so the drain is bounded too.
  scheduleChannelHealthCheck();
  scheduleMeetingLapseSweep();
  scheduleSeatAccessSweep();
  scheduleTeamActivitySweep();
  scheduleResponseEscalation();
  scheduleEdgePurge();
  scheduleChatFileSweep();
  scheduleStagedMediaSweep();
  scheduleRetentionSweep();
  scheduleCaseReview();
  scheduleDocReading();
  scheduleAgentCallReviews();
  scheduleJourneyTick();
  scheduleTimeBasedAutomations();
  scheduleTimeRunsPurge();
  scheduleSendProtectionPurge();
  scheduleDealRoomReconcile();
  scheduleSubmissionGroups();
  scheduleCaseSla();
  scheduleCaseGroupEnds();
  scheduleMemoryExpiry();
  scheduleKbGapRecompute();
  scheduleKbLearning();
  scheduleBrainTests();
  scheduleWebhookInbox();
  scheduleInboundMediaRetry();
  scheduleWebhookOutbox();
  schedulePbxCron();
  schedulePushDispatch();
  scheduleCalendarReminders();
  scheduleAssistHousekeeping();
  schedulePersonalImports();
  scheduleMissedMessages();
  scheduleReconnectReminders();
  scheduleStaffAlerts();
  scheduleToSubmitAlerts();
  scheduleUnfundedStaff();
  scheduleMorningBriefs();
  scheduleFundingMessages();
  scheduleChangeChecks();
  scheduleCaseAgents();
  scheduleOwnerDrafts();
  scheduleAgentProposalExpiry();
  scheduleWithdrawals();
  scheduleWaHistoryHousekeeping();
  scheduleHrSweep();
  scheduleDeskTrayEscalation();
  scheduleGroupIntakeRetry();
  scheduleDeskDigests();
  scheduleDeskJudgments();
  scheduleCaseCsat();
  scheduleHrAutomsgDrain();
  scheduleNotetakerRefresh();

  return drainDueExecutions();
}

/** No new row is claimed after this; the tick answers at the latest then. */
export const DRAIN_BUDGET_MS = 25_000;
/** Accounts worked at the same time. */
const DRAIN_LANES = 5;
/** A run that takes longer goes on by itself and the lane turns to the next
 *  account; the run's own account waits until it has ended. */
const DRAIN_ROW_MS = 5_000;

const SLOW = Symbol('slow');

/** `work`, or SLOW after `ms`; the work itself goes on. */
async function within<T>(
  work: Promise<T>,
  ms: number
): Promise<T | typeof SLOW> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<typeof SLOW>((resolve) => {
    timer = setTimeout(() => resolve(SLOW), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, slow]);
  } finally {
    clearTimeout(timer);
  }
}

type PendingRow = Record<string, unknown> & { account_id: string };

async function drainDueExecutions(): Promise<NextResponse> {
  const deadline = Date.now() + DRAIN_BUDGET_MS;
  const progress = { processed: 0 };
  const work = drainRows(deadline, progress);
  const answer = await within(work, DRAIN_BUDGET_MS);
  if (answer !== SLOW) return answer;
  // Keeps the process up for the runs still going (a restart waits).
  after(() => work.then(() => undefined));
  return NextResponse.json({ processed: progress.processed, unfinished: true });
}

async function drainRows(
  deadline: number,
  progress: { processed: number }
): Promise<NextResponse> {
  const admin = supabaseAdmin();
  try {
    await failInterruptedExecutions();
  } catch (err) {
    console.error('[automations-cron] interrupted sweep failed:', err);
  }

  let rows: PendingRow[];
  try {
    const now = new Date().toISOString();
    rows = await fairDueRows(async (excluded) => {
      let query = admin
        .from('automation_pending_executions')
        .select('*')
        .eq('status', 'pending')
        .lte('run_at', now);
      if (excluded.length)
        query = query.not('account_id', 'in', `(${excluded.join(',')})`);
      const { data, error } = await query
        .order('run_at', { ascending: true })
        .limit(FAIR_PAGE);
      if (error) throw error;
      return (data ?? []) as PendingRow[];
    });
  } catch (error) {
    return serverErrorResponse('GET /api/automations/cron', error);
  }

  // One row per account and round. An account is taken while its run goes
  // on, however slow, and free again once that run has ended: never two runs
  // of one account at once.
  const queue = [...rows];
  const running = new Map<string, Promise<void>>();
  const lane = async () => {
    while (queue.length > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      const at = queue.findIndex((row) => !running.has(row.account_id));
      if (at < 0) {
        // Only rows of accounts being worked are left: until one is free.
        await within(Promise.race(running.values()), left);
        continue;
      }
      const [row] = queue.splice(at, 1);
      const run = runPendingRow(admin, row, progress).finally(() => {
        running.delete(row.account_id);
      });
      running.set(row.account_id, run);
      await within(run, Math.min(DRAIN_ROW_MS, left));
    }
  };
  await Promise.all(Array.from({ length: DRAIN_LANES }, lane));
  // Keeps the process up for the runs still going.
  const slowRuns = [...running.values()];
  if (slowRuns.length)
    after(() => Promise.allSettled(slowRuns).then(() => undefined));
  return NextResponse.json({ processed: progress.processed });
}

/** Claim one row and resume its run. Never throws: a run that throws is
 *  left `running` for the interrupted sweep, as a killed one is. */
async function runPendingRow(
  admin: ReturnType<typeof supabaseAdmin>,
  row: PendingRow,
  progress: { processed: number }
): Promise<void> {
  try {
    const { data: claim } = await admin
      .from('automation_pending_executions')
      .update({ status: 'running', claimed_at: new Date().toISOString() })
      .eq('id', row.id as string)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();
    if (!claim) return;
    await resumePendingExecution({
      id: row.id as string,
      automation_id: row.automation_id as string,
      // account_id is NOT NULL on automation_pending_executions
      // post-017; the engine uses it for tenant-scoped lookups.
      account_id: row.account_id as string,
      user_id: row.user_id as string,
      contact_id: (row.contact_id as string | null) ?? null,
      log_id: (row.log_id as string | null) ?? null,
      parent_step_id: (row.parent_step_id as string | null) ?? null,
      branch: (row.branch as 'yes' | 'no' | null) ?? null,
      next_step_position: row.next_step_position as number,
      wait_step_id: (row.wait_step_id as string | null) ?? null,
      attempts: (row.attempts as number | null) ?? 0,
      context: (row.context as AutomationContext) ?? {},
    });
    progress.processed++;
  } catch (err) {
    console.error('[automations-cron] a waiting run failed:', row.id, err);
  }
}
