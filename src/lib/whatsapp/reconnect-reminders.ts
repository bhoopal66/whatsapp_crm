// ============================================================
// Reconnect reminders — a staff member's own WhatsApp (a personal OpenWA
// number, migration 190) that stays disconnected.
//
// channel-health.ts rings the holder once, when the number drops. If they
// miss it, nothing else does: their chats stop arriving and every reply
// fails until they scan the QR again. So while the number stays down,
// this job (automations cron) rings them again twice a day, a bell that
// also pushes (109's trigger; push quiet hours apply there).
//
// Defaults (product owner, 2026-12-04; reversible here):
//  - slots at 10:00 and 15:00 in the workspace's time zone: the zone an
//    admin saved for team activity, else Asia/Dubai. A slot is open for
//    2 hours from its start (10:00-12:00, 15:00-17:00), so a late tick
//    still sends once; outside those windows nothing is sent. (A slot
//    that ran until the next one rang off-schedule: a drop at 14:00 got
//    a "10:00" reminder at 14:30, and a deploy at 13:00 rang every
//    long-down number at once.)
//  - only a number already down at the slot's start (`updated_at` at or
//    before 10:00 / 15:00) and down for at least 30 minutes when it is
//    sent: one that drops at 10:30 waits for 15:00 (its drop alert has
//    just rung), one that drops at 09:50 is reminded from 10:20.
//    `whatsapp_config` has no down-since column; the row's `updated_at`
//    is used. The status write that took the number down bumped it, so
//    it is never earlier than the drop: a later edit of the row can only
//    delay a reminder.
//  - only a number that was linked once (`connected_at`): a row still
//    waiting for its first QR is an abandoned connect, not a drop.
//  - never for a deactivated holder, never for a company number (its
//    admins had the transition alert), none once it is connected again.
//  - one per number per slot, across ticks, restarts and processes: the
//    insert into whatsapp_reconnect_reminders (391, primary key config +
//    slot) is the claim, and only the insert that wins rings.
//
// Never logs a phone number: ids only.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { shortName } from './channel-health';

/** Local hours a reminder slot starts at, in order. */
export const RECONNECT_REMINDER_HOURS = [10, 15] as const;
/** The workspace clock when no team activity time zone is saved. */
export const RECONNECT_REMINDER_TIME_ZONE = 'Asia/Dubai';
/** How long after its start a slot still sends. */
export const RECONNECT_SLOT_OPEN_MS = 2 * 3_600_000;
/** How long a number must have been down before it is reminded of. */
export const RECONNECT_MIN_DOWN_MS = 30 * 60_000;

export const RECONNECT_REMINDER_TYPE = 'whatsapp_reconnect_reminder';

interface LocalTime {
  date: string;
  hour: number;
  minute: number;
  second: number;
}

function localParts(now: Date, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    second: Number(get('second')),
  };
}

export interface ReminderSlot {
  /** Its local date and start hour, `2026-12-04T10`: the dedupe key. */
  key: string;
  /** The instant it started (10:00 or 15:00 local). */
  start: Date;
}

/**
 * The slot open at `now`, or null outside every slot's 2-hour window.
 * The start is `now` less the local time since the slot's hour, so a
 * daylight-saving change inside the window (never in Asia/Dubai) would
 * misplace it by that hour. An unknown time zone is read as Asia/Dubai.
 */
export function reminderSlot(now: Date, timeZone: string): ReminderSlot | null {
  let local: LocalTime;
  try {
    local = localParts(now, timeZone);
  } catch {
    local = localParts(now, RECONNECT_REMINDER_TIME_ZONE);
  }
  for (const h of RECONNECT_REMINDER_HOURS) {
    const sinceMs =
      ((local.hour - h) * 3600 + local.minute * 60 + local.second) * 1000 +
      now.getUTCMilliseconds();
    if (sinceMs < 0 || sinceMs >= RECONNECT_SLOT_OPEN_MS) continue;
    return {
      key: `${local.date}T${String(h).padStart(2, '0')}`,
      start: new Date(now.getTime() - sinceMs),
    };
  }
  return null;
}

/** The bell's words: what is wrong and the fix, on their own phone. */
export function reconnectReminder(name: string): {
  title: string;
  body: string;
} {
  return {
    title: `Reconnect your WhatsApp ${name}`,
    body:
      `Your WhatsApp (${name}) is disconnected. Open Settings → Profile → ` +
      'My WhatsApp and scan the QR code with your phone, from WhatsApp → ' +
      'Linked devices. Until then no messages arrive from customers and ' +
      'every reply from this number fails.',
  };
}

interface PersonalRow {
  id: string;
  account_id: string;
  user_id: string | null;
  label: string | null;
  waba_id: string | null;
  phone_number_id: string;
  status: string;
  connected_at: string | null;
  updated_at: string | null;
}

export interface ReconnectReminderSummary {
  /** Personal numbers down long enough, with a live holder, in a slot. */
  due: number;
  sent: number;
  /** Already reminded in this slot (another tick or process won). */
  claimed: number;
  failed: number;
}

export interface ReconnectReminderDeps {
  now?: () => Date;
}

/**
 * One pass over every personal OpenWA number on the install. Needs the
 * service-role client: it reads every account and writes bells for other
 * users. Throws only when the numbers cannot be read; one bad number is
 * counted in `failed`.
 */
export async function runReconnectReminders(
  admin: SupabaseClient,
  deps: ReconnectReminderDeps = {}
): Promise<ReconnectReminderSummary> {
  const now = (deps.now ?? (() => new Date()))();
  const summary: ReconnectReminderSummary = {
    due: 0,
    sent: 0,
    claimed: 0,
    failed: 0,
  };

  const { data: numbers, error } = await admin
    .from('whatsapp_config')
    .select(
      'id, account_id, user_id, label, waba_id, phone_number_id, status, connected_at, updated_at'
    )
    .eq('provider', 'openwa')
    .eq('is_personal', true);
  if (error) throw new Error(`personal numbers not read: ${error.message}`);

  const down = ((numbers ?? []) as PersonalRow[]).filter((row) => {
    if (!row.user_id || row.status === 'connected' || !row.connected_at) {
      return false;
    }
    const since = Date.parse(row.updated_at ?? '');
    return (
      Number.isFinite(since) && now.getTime() - since >= RECONNECT_MIN_DOWN_MS
    );
  });
  if (down.length === 0) return summary;

  const accountIds = [...new Set(down.map((r) => r.account_id))];
  const [zones, people] = await Promise.all([
    admin
      .from('team_activity_settings')
      .select('account_id, timezone')
      .in('account_id', accountIds),
    admin
      .from('profiles')
      .select('account_id, user_id, deactivated_at')
      .in('user_id', [...new Set(down.map((r) => r.user_id as string))]),
  ]);
  if (people.error) {
    throw new Error(`holders not read: ${people.error.message}`);
  }
  // No saved zone (or not readable): the workspace clock default.
  const zoneOf = new Map<string, string>();
  for (const z of (zones.data ?? []) as Array<{
    account_id: string;
    timezone: string | null;
  }>) {
    if (z.timezone) zoneOf.set(z.account_id, z.timezone);
  }
  const live = new Set(
    (
      (people.data ?? []) as Array<{
        account_id: string;
        user_id: string;
        deactivated_at: string | null;
      }>
    )
      .filter((p) => p.deactivated_at === null)
      .map((p) => `${p.account_id}:${p.user_id}`)
  );

  for (const row of down) {
    if (!live.has(`${row.account_id}:${row.user_id}`)) continue;
    const slot = reminderSlot(
      now,
      zoneOf.get(row.account_id) ?? RECONNECT_REMINDER_TIME_ZONE
    );
    // Down since before the slot began, or it waits for the next one.
    if (!slot || Date.parse(row.updated_at ?? '') > slot.start.getTime()) {
      continue;
    }
    summary.due++;
    try {
      const outcome = await remind(admin, row, slot.key);
      summary[outcome]++;
    } catch (err) {
      summary.failed++;
      console.error(
        `[reconnect-reminders] ${row.id}: reminder failed:`,
        err instanceof Error ? err.message : err
      );
    }
  }
  return summary;
}

/**
 * Claim the slot, then ring. A bell the database refused gives the claim
 * back; one whose answer was lost keeps it.
 */
async function remind(
  admin: SupabaseClient,
  row: PersonalRow,
  slot: string
): Promise<'sent' | 'claimed'> {
  const { error: claimError } = await admin
    .from('whatsapp_reconnect_reminders')
    .insert({
      config_id: row.id,
      slot_key: slot,
      account_id: row.account_id,
      user_id: row.user_id,
    });
  if (claimError) {
    if (claimError.code === '23505') return 'claimed';
    throw new Error(`slot not claimed: ${claimError.message}`);
  }

  const words = reconnectReminder(
    shortName({
      label: row.label ?? '',
      wabaId: row.waba_id,
      phoneNumberId: row.phone_number_id,
    })
  );
  const { error: bellError } = await admin.from('notifications').insert({
    account_id: row.account_id,
    user_id: row.user_id,
    type: RECONNECT_REMINDER_TYPE,
    conversation_id: null,
    contact_id: null,
    actor_user_id: null,
    title: words.title,
    body: words.body,
    // personal: the holder's own number, as channel-health's alert.
    meta: { personal: true, config_id: row.id, slot },
  });
  if (bellError) {
    // Refused by PostgREST or Postgres (the error carries a code): no
    // bell was written, so give the slot back and the next tick tries
    // again; if that fails too, this slot is lost and the next one
    // reminds. A network failure or timeout has no code, and the bell
    // may have committed before its answer was lost: keep the claim, as
    // a missed reminder costs less than a second bell.
    if (typeof bellError.code === 'string' && bellError.code !== '') {
      await admin
        .from('whatsapp_reconnect_reminders')
        .delete()
        .eq('config_id', row.id)
        .eq('slot_key', slot);
    }
    throw new Error(`bell not saved: ${bellError.message}`);
  }
  console.log(
    `[reconnect-reminders] ${row.id} (account ${row.account_id}): reminded for ${slot}`
  );
  return 'sent';
}
