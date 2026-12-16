// ============================================================
// GET /api/whatsapp/broadcast/cron   (migration 053)
//
// Delivers scheduled campaigns that have come due. Meant to be hit on
// a schedule (Vercel Cron / GitHub Actions / any pinger) — same shared
// secret and header as the automation and flow crons
// (`AUTOMATION_CRON_SECRET` in `x-cron-secret`).
//
// The wizard writes a scheduled campaign exactly as it writes a live
// one — `broadcasts` row + frozen `broadcast_recipients` — but with
// status 'scheduled' and no send loop. This route is that loop, and it
// is deliberately the *resume* machinery from migration 038 rather
// than a third fan-out: claim the delivery lock, plan from the
// recipient rows, `deliverBroadcast`, finalize. Two things are
// specific to scheduling:
//
//   - quiet hours: a campaign due inside its window is pushed to the
//     moment the window ends instead of sent;
//   - the claim doubles as the "who runs it" decision — a campaign
//     picked up by two overlapping cron ticks is delivered once.
//
// Responds after claiming and planning; the fan-out itself runs in
// `after()`, capped per campaign like a resume pass. A very large
// campaign needs more than one pass, and a pass can stop early (quiet
// hours, the number's daily limit, a logged-out phone) or die with the
// process: leftovers stay 'pending', the campaign stays 'sending', and a
// later tick continues it, one per account and tick, for a week after its
// appointment. So is a campaign the public API created, for a week after
// that: nobody has a tab open on it. The mark of one is a NULL
// `audience_filter`: the wizard always writes it, and
// `create_broadcast_with_recipients`, which only the API calls, never
// does (pinned in `cron-continue.test.ts`). Such a campaign has no quiet
// hours to obey, so it is continued in the daytime only
// (`apiCampaignNight`). One sent from the wizard has no appointment and is
// finished by the tab or by Resume.
//
// Every tick also replays Meta receipts that no recipient row matched
// when they arrived (migration 066), so a lost 'failed' is still
// counted within a minute.
// ============================================================

import { timingSafeEqual } from 'node:crypto';
import { NextResponse, after } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  BroadcastError,
  finalizeBroadcastStatus,
  reconcileBroadcastStatuses,
} from '@/lib/whatsapp/broadcast-core';
import {
  failRefusedCampaign,
  mayContinueBroadcast,
  recordContinueRefusal,
  waitForNumber,
  type ContinueCandidate,
} from '@/lib/whatsapp/broadcast-continue';
import { runBroadcastPass } from '@/lib/whatsapp/broadcast-pass';
import {
  claimBroadcastDelivery,
  DELIVERY_LOCK_STALE_MS,
  markBroadcastSending,
  planBroadcastResume,
  releaseBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';
import {
  isInQuietHours,
  nextAllowedSendTime,
  parseQuietHours,
  type QuietHours,
} from '@/lib/broadcasts/quiet-hours';
import { DEFAULT_TIMEZONE } from '@/lib/response-times/hours';
import { serverErrorResponse } from '@/lib/api/server-error';
import { FAIR_PAGE, fairDueRows } from '@/lib/cron/fair';

export const maxDuration = 300;

/**
 * Campaigns started per tick, each up to 1 000 sequential sends. Only an
 * account's second and later ones: every account gets its first.
 */
const MAX_PER_TICK = 5;

/** No campaign is begun after this long; the next tick goes on. */
const TICK_MS = 40_000;

/** A campaign still being planned after this long is left to itself. */
const ROW_MS = 10_000;

/** How long after its appointment (API: its creation) one is continued. */
const CONTINUE_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

/** When an API campaign, which has no quiet hours, is not continued. */
const API_NIGHT = { start: '21:00', end: '08:00' };

interface DueRow {
  id: string;
  account_id: string;
  scheduled_at: string;
  quiet_hours: unknown;
}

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

  const admin = supabaseAdmin();
  const now = new Date();

  // Every tick, due campaigns or not: Meta receipts that arrived before
  // their recipient row carried the wamid (migration 066). The end of a
  // delivery pass runs it too, but the last receipts of a pass land
  // after it. Awaited here, never floated — see the after() rule.
  const reconciled = await reconcileBroadcastStatuses();

  // Every workspace's turn, longest untouched first: every try writes the
  // row (the lock, the release, `setAside`), so one that threw or hung goes
  // to the back instead of heading the next tick. One whose lock is held is
  // not read at all.
  const deadline = Date.now() + TICK_MS;
  const nowIso = now.toISOString();
  const stale = new Date(+now - DELIVERY_LOCK_STALE_MS).toISOString();
  let due: DueRow[];
  try {
    due = await fairDueRows(async (excluded) => {
      let query = admin
        .from('broadcasts')
        .select('id, account_id, scheduled_at, quiet_hours')
        .eq('status', 'scheduled')
        .lte('scheduled_at', nowIso)
        .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${stale}`);
      if (excluded.length)
        query = query.not('account_id', 'in', `(${excluded.join(',')})`);
      const { data, error } = await query
        .order('updated_at', { ascending: true })
        .limit(FAIR_PAGE);
      if (error) throw error;
      return (data ?? []) as DueRow[];
    });
  } catch (error) {
    return serverErrorResponse('GET /api/whatsapp/broadcast/cron', error);
  }
  const count = { started: 0, deferred: 0, skipped: 0 };
  const startedOf = new Set<string>();

  for (const row of due) {
    if (Date.now() >= deadline) break;
    if (count.started >= MAX_PER_TICK && startedOf.has(row.account_id))
      continue;
    const outcome = await settleInTime(admin, row, deadline, () =>
      startDue(admin, row, now)
    );
    count[outcome === 'slow' ? 'skipped' : outcome]++;
    // A slow one may yet start behind the answer: it is the account's turn.
    if (outcome === 'started' || outcome === 'slow')
      startedOf.add(row.account_id);
  }

  // Scheduled and API campaigns a capped, stopped or killed pass left
  // unfinished. A new API campaign is left to its request first; that also
  // covers one whose request could not take the delivery lock.
  // Longest untouched first: a campaign that just had its pass goes to
  // the back, and one that may not run yet does not use the tick.
  const weekAgo = new Date(+now - CONTINUE_WITHIN_MS).toISOString();
  let unfinished: UnfinishedRow[] = [];
  try {
    unfinished = await fairDueRows(async (excluded) => {
      let query = admin
        .from('broadcasts')
        .select('id, account_id, scheduled_at, quiet_hours, updated_at')
        .eq('status', 'sending')
        .or(
          `and(scheduled_at.lte.${nowIso},scheduled_at.gte.${weekAgo}),` +
            `and(scheduled_at.is.null,audience_filter.is.null,created_at.lte.${stale},created_at.gte.${weekAgo})`
        )
        .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${stale}`);
      if (excluded.length)
        query = query.not('account_id', 'in', `(${excluded.join(',')})`);
      const { data, error } = await query
        .order('updated_at', { ascending: true })
        .limit(FAIR_PAGE);
      if (error) throw error;
      return (data ?? []) as UnfinishedRow[];
    });
  } catch (error) {
    console.error(
      '[broadcast-cron] unfinished campaigns:',
      (error as { message?: string }).message
    );
  }

  // One per account and tick.
  const continued = new Set<string>();
  for (const row of unfinished) {
    if (Date.now() >= deadline) break;
    if (continued.has(row.account_id)) continue;
    const outcome = await settleInTime(admin, row, deadline, () =>
      continueBroadcast(admin, row, now)
    );
    count[outcome === 'slow' ? 'skipped' : outcome]++;
    if (outcome === 'started' || outcome === 'slow')
      continued.add(row.account_id);
  }

  return NextResponse.json({ ...count, reconciled });
}

type Outcome = 'started' | 'deferred' | 'skipped';

/**
 * One campaign's try, which never stops the next one's: one that throws is
 * set aside, one that takes too long ('slow') goes on by itself behind the
 * answer and may still start.
 */
async function settleInTime(
  admin: SupabaseClient,
  row: { id: string },
  deadline: number,
  run: () => Promise<Outcome>
): Promise<Outcome | 'slow'> {
  const settled = run().catch(async (err): Promise<Outcome> => {
    console.error(
      `[broadcast-cron] ${row.id} failed:`,
      err instanceof Error ? err.message : err
    );
    await setAside(admin, row.id);
    return 'skipped';
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<null>((resolve) => {
    timer = setTimeout(
      () => resolve(null),
      Math.max(0, Math.min(ROW_MS, deadline - Date.now()))
    );
  });
  const outcome = await Promise.race([settled, slow]);
  clearTimeout(timer);
  if (outcome) return outcome;
  console.error(`[broadcast-cron] ${row.id} is slow, left to itself`);
  after(() => settled.then(() => undefined));
  return 'slow';
}

/** To the back of its queue: any write sets `updated_at` (trigger). */
async function setAside(admin: SupabaseClient, id: string): Promise<void> {
  try {
    await admin
      .from('broadcasts')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', id);
  } catch {
    // The next tick tries it again.
  }
}

/** Start a campaign that has come due, if it may be sent now. */
async function startDue(
  admin: SupabaseClient,
  row: DueRow,
  now: Date
): Promise<Outcome> {
  // Quiet hours: don't send, move the appointment.
  const quiet = parseQuietHours(row.quiet_hours);
  if (quiet && isInQuietHours(now, quiet)) {
    const next = nextAllowedSendTime(now, quiet);
    await admin
      .from('broadcasts')
      .update({ scheduled_at: next.toISOString() })
      .eq('id', row.id)
      .eq('status', 'scheduled');
    return 'deferred';
  }

  // Claim BEFORE planning — the same guard as the Resume button. A
  // second tick overlapping this one finds the lock taken and moves on.
  const claimedAt = new Date();
  const token = claimedAt.toISOString();
  const claimed = await claimBroadcastDelivery(
    admin,
    row.account_id,
    row.id,
    claimedAt
  );
  if (!claimed) {
    return 'skipped';
  }

  try {
    const { plan } = await planBroadcastResume(
      admin,
      row.account_id,
      row.id,
      'pending'
    );
    await markBroadcastSending(admin, row.id);
    after(() => runBroadcastPass(admin, plan, token));
    return 'started';
  } catch (err) {
    await releaseBroadcastDelivery(admin, row.id, token).catch(() => {});
    if (err instanceof BroadcastError && err.code === 'nothing_to_resume') {
      // Every recipient already terminal (e.g. all stamped failed for
      // want of a phone) — settle the status so it stops coming due.
      await finalizeBroadcastStatus(admin, row.id).catch(() => {});
      return 'skipped';
    }
    if (
      err instanceof BroadcastError &&
      (err.code === 'quiet_hours' ||
        err.code === 'internal' ||
        err.code === 'campaign_stopped')
    ) {
      // The window began since the check above: the next tick moves
      // the appointment. Or the database did not answer: it stays due.
      // Or someone stopped it in between.
      return 'skipped';
    }
    if (
      err instanceof BroadcastError &&
      err.code === 'whatsapp_not_configured' &&
      (await waitForNumber(admin, row, err.message, now))
    ) {
      // Someone may connect the number again: the appointment moved.
      return 'deferred';
    }
    // Other channel / template problems are per-account and won't fix
    // themselves by retrying every minute: mark the campaign failed so
    // it surfaces on the detail page instead of silently re-queuing.
    console.error(
      `[broadcast-cron] planning ${row.id} failed:`,
      err instanceof Error ? err.message : err
    );
    if (err instanceof BroadcastError && err.code === 'template_refused') {
      await failRefusedCampaign(admin, row.id, err.message);
      return 'skipped';
    }
    // The page shows why it failed; the rest stay pending for Resume.
    await recordContinueRefusal(
      admin,
      row.id,
      err instanceof BroadcastError
        ? err.message
        : 'The campaign could not be started.'
    ).catch(() => {});
    await admin
      .from('broadcasts')
      .update({ status: 'failed', updated_at: now.toISOString() })
      .eq('id', row.id)
      .eq('status', 'scheduled');
    return 'skipped';
  }
}

interface UnfinishedRow extends ContinueCandidate {
  /** Null: the public API created it. */
  scheduled_at: string | null;
  quiet_hours: unknown;
}

/** `API_NIGHT` in the account's time zone. Throws when it cannot be read. */
async function apiCampaignNight(
  admin: SupabaseClient,
  accountId: string
): Promise<QuietHours> {
  const { data, error } = await admin
    .from('team_activity_settings')
    .select('timezone')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw new Error(`time zone read failed: ${error.message}`);
  return (
    parseQuietHours({ ...API_NIGHT, tz: data?.timezone }) ?? {
      ...API_NIGHT,
      tz: DEFAULT_TIMEZONE,
    }
  );
}

/** Start the next pass of an unfinished campaign, if it may run now. */
async function continueBroadcast(
  admin: SupabaseClient,
  row: UnfinishedRow,
  now: Date
): Promise<'started' | 'skipped'> {
  const claimedAt = new Date();
  const token = claimedAt.toISOString();
  let claimed = false;
  try {
    const quiet =
      parseQuietHours(row.quiet_hours) ??
      (row.scheduled_at ? null : await apiCampaignNight(admin, row.account_id));
    if (quiet && isInQuietHours(now, quiet)) return 'skipped';
    if (!(await mayContinueBroadcast(admin, row, now))) return 'skipped';
    claimed = await claimBroadcastDelivery(
      admin,
      row.account_id,
      row.id,
      claimedAt
    );
    if (!claimed) return 'skipped';

    const { plan } = await planBroadcastResume(
      admin,
      row.account_id,
      row.id,
      'pending',
      { standIn: false }
    );
    // Read again before every send, so a pass also stops when they begin.
    after(() => runBroadcastPass(admin, { ...plan, quietHours: quiet }, token));
    return 'started';
  } catch (err) {
    const code = err instanceof BroadcastError ? err.code : null;
    if (code === 'nothing_to_resume') {
      await finalizeBroadcastStatus(admin, row.id).catch(() => {});
    } else {
      console.error(
        `[broadcast-cron] continuing ${row.id} failed:`,
        err instanceof Error ? err.message : err
      );
      if (claimed && code === 'template_refused') {
        await failRefusedCampaign(
          admin,
          row.id,
          (err as BroadcastError).message
        ).catch(() => {});
      } else if (
        claimed &&
        code &&
        code !== 'internal' &&
        code !== 'campaign_stopped' &&
        code !== 'quiet_hours'
      ) {
        await recordContinueRefusal(
          admin,
          row.id,
          (err as BroadcastError).message
        ).catch(() => {});
      }
    }
    if (claimed) {
      await releaseBroadcastDelivery(admin, row.id, token).catch(() => {});
    }
    return 'skipped';
  }
}
