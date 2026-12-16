/**
 * Staff alerts (415): the cron runner. Each tick queues the sends of every
 * rule now due (staff_alert_claim_due, once per rule per day), claims up
 * to 20 of them (staff_alert_claim_sends marks them 'sending') and sends
 * them one by one, recording each outcome with staff_alert_finish.
 *
 * A claimed send is finished exactly once and never sent again unless its
 * outcome is 'retry' (nothing went out); one left without an outcome is
 * failed 'interrupted' by the SQL, never resent. One row's failure never
 * stops the others; a failed claim throws (the cron logs it). Past
 * STAFF_ALERT_RUN_BUDGET_MS the run stops sending and hands each row it
 * has not tried back to the queue ('retry', due at once).
 *
 * A rule's number that certainly sent nothing (disconnected, at its daily
 * limit, refused) is stood in for by another one, and a number scanned for
 * these messages alone (443) sends them all (any-number.ts).
 *
 * Never logs a phone number or a message: ids only.
 *
 * Server-only. `admin` must be the service-role client.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import {
  isLinkedDeviceProvider,
  loadAutomationNumber,
  loadChannels,
  type AutomationNumber,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import { sendTemplate, sendText } from '@/lib/whatsapp/provider';

import { NOTHING_SENT, sendFromAnyNumber } from './any-number';
import { staffAlertVars } from './render';
import {
  sendStaffAlert,
  staffAlertError,
  type StaffAlertSendOutcome,
  type StaffAlertSendRequest,
  type StaffAlertTemplate,
} from './send';
import { STAFF_ALERT_LIMITS, type StaffAlertPlaceholder } from './types';
import { splitError } from './view';

/** Sends claimed per tick. */
export const STAFF_ALERT_CLAIM_LIMIT = 20;
/** Pause between two sends on one linked-device number. */
export const STAFF_ALERT_SEND_GAP_MS = 1_000;
/**
 * A run sends nothing after this long from its start. It must end well
 * before the two 10-minute marks: the cron's singleFlight lets a second
 * run start then, and its claim fails a row still 'sending' as
 * 'interrupted', which this run would otherwise go on to send.
 */
export const STAFF_ALERT_RUN_BUDGET_MS = 5 * 60_000;

/** A row of staff_alert_claim_sends. */
export interface ClaimedStaffAlertSend {
  send_id: string;
  account_id: string;
  user_id: string;
  full_name: string | null;
  phone: string;
  observed_count: number;
  local_date: string;
  attempts: number;
  rule_id: string;
  rule_name: string;
  kind: string;
  check_time: string;
  count_from: string;
  min_count: number;
  channel_id: string | null;
  message_text: string | null;
  template_id: string | null;
  template_params: StaffAlertPlaceholder[] | null;
}

export interface RunnerDeps {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  loadChannels: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<WhatsAppChannel[]>;
  loadAutomation: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<AutomationNumber | null>;
  send: (req: StaffAlertSendRequest) => Promise<StaffAlertSendOutcome>;
}

export interface StaffAlertRunResult {
  queued: number;
  sent: number;
  failed: number;
  skipped: number;
  retried: number;
}

function defaultDeps(admin: SupabaseClient): RunnerDeps {
  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    loadChannels,
    loadAutomation: loadAutomationNumber,
    send: (req) =>
      sendStaffAlert(
        { admin, sendText, sendTemplate, checkAutoStartAllowed },
        req
      ),
  };
}

async function readTemplates(
  admin: SupabaseClient,
  rows: ClaimedStaffAlertSend[]
): Promise<Map<string, StaffAlertTemplate> | null> {
  const ids = [
    ...new Set(
      rows.map((r) => r.template_id).filter((id): id is string => !!id)
    ),
  ];
  const map = new Map<string, StaffAlertTemplate>();
  if (ids.length === 0) return map;
  const { data, error } = await admin
    .from('message_templates')
    .select('*')
    .in('id', ids);
  if (error) {
    console.error('[staff-alerts] could not read templates:', error.message);
    return null;
  }
  for (const t of (data ?? []) as StaffAlertTemplate[]) map.set(t.id, t);
  return map;
}

/** Nothing went out: queued again at once. The claim counted an attempt. */
const NOT_TRIED = {
  outcome: 'retry',
  text: null,
  error:
    'gateway_unavailable: the run ran out of time before this send; nothing went out',
} satisfies StaffAlertSendOutcome;

/**
 * The second tries whose first certainly sent nothing: like a first try,
 * another number may stand in. Its error is still on the row; by a third
 * try only the second one's is, so that one stays on its own number.
 */
async function nothingSentYet(
  admin: SupabaseClient,
  rows: ClaimedStaffAlertSend[]
): Promise<Set<string>> {
  const ids = rows.filter((r) => r.attempts === 2).map((r) => r.send_id);
  if (ids.length === 0) return new Set();
  const { data, error } = await admin
    .from('staff_alert_sends')
    .select('id, error')
    .in('id', ids);
  if (error)
    console.error('[staff-alerts] could not read first tries:', error.message);
  // The last two: the numbers or the template could not be read.
  const codes = [...NOTHING_SENT, 'channel_unusable', 'template_missing'];
  return new Set(
    ((data ?? []) as Array<{ id: string; error: string | null }>)
      .filter(
        (r) =>
          r.error === NOT_TRIED.error ||
          codes.includes(splitError(r.error).code)
      )
      .map((r) => r.id)
  );
}

export async function runStaffAlerts(
  admin: SupabaseClient,
  overrides: Partial<RunnerDeps> = {}
): Promise<StaffAlertRunResult> {
  const deps = { ...defaultDeps(admin), ...overrides };
  const startedAt = deps.now().getTime();
  const outOfTime = () =>
    deps.now().getTime() - startedAt >= STAFF_ALERT_RUN_BUDGET_MS;
  const out: StaffAlertRunResult = {
    queued: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    retried: 0,
  };

  const due = await admin.rpc('staff_alert_claim_due', {
    p_now: deps.now().toISOString(),
  });
  if (due.error)
    throw new Error(`staff_alert_claim_due failed: ${due.error.message}`);
  out.queued = typeof due.data === 'number' ? due.data : 0;

  const claimed = await admin.rpc('staff_alert_claim_sends', {
    p_limit: STAFF_ALERT_CLAIM_LIMIT,
    p_now: deps.now().toISOString(),
  });
  if (claimed.error)
    throw new Error(`staff_alert_claim_sends failed: ${claimed.error.message}`);
  const rows = (
    Array.isArray(claimed.data) ? claimed.data : []
  ) as ClaimedStaffAlertSend[];
  if (rows.length === 0) return out;

  const finish = async (
    row: ClaimedStaffAlertSend,
    o: StaffAlertSendOutcome,
    retryNow = false
  ) => {
    const counter = {
      sent: 'sent',
      failed: 'failed',
      skipped: 'skipped',
      retry: 'retried',
    } as const;
    out[counter[o.outcome]] += 1;
    const retryAt =
      o.outcome === 'retry'
        ? new Date(
            deps.now().getTime() +
              (retryNow ? 0 : STAFF_ALERT_LIMITS.retryDelayMinutes * 60_000)
          ).toISOString()
        : null;
    try {
      const { error } = await admin.rpc('staff_alert_finish', {
        p_send_id: row.send_id,
        p_outcome: o.outcome,
        p_message_text: o.text,
        p_provider_message_id: o.outcome === 'sent' ? o.messageId : null,
        p_error: o.outcome === 'sent' ? null : o.error,
        p_retry_at: retryAt,
      });
      if (error)
        console.error(
          '[staff-alerts] could not record send',
          row.send_id,
          error.message
        );
    } catch (err) {
      console.error(
        '[staff-alerts] could not record send',
        row.send_id,
        err instanceof Error ? err.name : err
      );
    }
  };

  const templates = await readTemplates(admin, rows);
  const asFirst = await nothingSentYet(admin, rows);
  const byAccount = new Map<string, ClaimedStaffAlertSend[]>();
  for (const row of rows) {
    const list = byAccount.get(row.account_id) ?? [];
    list.push(row);
    byAccount.set(row.account_id, list);
  }

  const usedChannels = new Set<string>();
  for (const [accountId, accountRows] of byAccount) {
    if (outOfTime()) {
      for (const row of accountRows) await finish(row, NOT_TRIED, true);
      continue;
    }
    let channels: Map<string, WhatsAppChannel>;
    let automation: AutomationNumber | null;
    try {
      automation = await deps.loadAutomation(admin, accountId);
      channels = new Map(
        (await deps.loadChannels(admin, accountId)).map((c) => [c.id, c])
      );
    } catch (err) {
      // Nothing was sent: try again next time.
      const detail = err instanceof Error ? err.message : String(err);
      for (const row of accountRows) {
        await finish(row, {
          outcome: 'retry',
          text: null,
          error: staffAlertError('channel_unusable', detail, row.phone),
        });
      }
      continue;
    }

    for (const row of accountRows) {
      if (outOfTime()) {
        await finish(row, NOT_TRIED, true);
        continue;
      }
      let outcome: StaffAlertSendOutcome;
      const channel = row.channel_id
        ? (channels.get(row.channel_id) ?? null)
        : null;
      if (row.channel_id && !channel && !automation) {
        outcome = {
          outcome: 'failed',
          text: null,
          error: 'channel_unusable: the number is gone',
        };
      } else if (row.template_id && templates === null) {
        // Nothing was sent: try again next time.
        outcome = {
          outcome: 'retry',
          text: null,
          error: 'template_missing: the template could not be read',
        };
      } else {
        // An earlier try may have gone out, so a retry stays on its own
        // number, unless that try certainly sent nothing.
        const firstTry = row.attempts <= 1 || asFirst.has(row.send_id);
        const res = await sendFromAnyNumber({
          wanted: channel,
          channels: firstTry ? [...channels.values()] : [],
          automation: automation && {
            ...automation,
            fallback: automation.fallback && firstTry,
          },
          before: async (c) => {
            if (isLinkedDeviceProvider(c.provider) && usedChannels.has(c.id))
              await deps.sleep(STAFF_ALERT_SEND_GAP_MS);
            return outOfTime() ? NOT_TRIED : null;
          },
          send: async (req) => {
            const o = await deps.send(req);
            if (req.channel && o.text !== null)
              usedChannels.add(req.channel.id);
            return o;
          },
          req: {
            accountId,
            template: row.template_id
              ? (templates?.get(row.template_id) ?? null)
              : null,
            phone: row.phone,
            messageText: row.message_text ?? '',
            templateParams: row.template_params ?? [],
            vars: staffAlertVars({
              fullName: row.full_name ?? '',
              observed: row.observed_count,
              rule: {
                name: row.rule_name,
                min_count: row.min_count,
                check_time: row.check_time,
                count_from: row.count_from,
              },
              localDate: row.local_date,
            }),
            idempotencyKey: `staff-alert:${row.send_id}`,
          },
        });
        outcome = res.outcome;
      }
      await finish(row, outcome, outcome === NOT_TRIED);
    }
  }
  return out;
}
