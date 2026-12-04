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
//    admin saved for team activity, else Asia/Dubai. A slot lasts until
//    the next one (10:00-15:00, 15:00-midnight), so a late or missed tick
//    still sends once; nothing is sent from midnight to 10:00.
//  - only a number down for at least 30 minutes. `whatsapp_config` has
//    no down-since column; the row's `updated_at` is used. The status
//    write that took the number down bumped it, so it is never earlier
//    than the drop: a later edit of the row can only delay a reminder.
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
/** How long a number must have been down before it is reminded of. */
export const RECONNECT_MIN_DOWN_MS = 30 * 60_000;

export const RECONNECT_REMINDER_TYPE = 'whatsapp_reconnect_reminder';

function localParts(
  now: Date,
  timeZone: string
): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
  };
}

/**
 * The slot `now` falls in, as its local date and start hour
 * (`2026-12-04T10`), or null before the day's first slot. An unknown
 * time zone is read as Asia/Dubai.
 */
export function reminderSlot(now: Date, timeZone: string): string | null {
  let local: { date: string; hour: number };
  try {
    local = localParts(now, timeZone);
  } catch {
    local = localParts(now, RECONNECT_REMINDER_TIME_ZONE);
  }
  let slotHour: number | null = null;
  for (const h of RECONNECT_REMINDER_HOURS) {
    if (local.hour >= h) slotHour = h;
  }
  if (slotHour === null) return null;
  return `${local.date}T${String(slotHour).padStart(2, '0')}`;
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
    if (!slot) continue;
    summary.due++;
    try {
      const outcome = await remind(admin, row, slot);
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

/** Claim the slot, then ring. A lost bell gives the claim back. */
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
    // Give the slot back so the next tick tries again; if that fails too,
    // this slot is lost and the next one reminds.
    await admin
      .from('whatsapp_reconnect_reminders')
      .delete()
      .eq('config_id', row.id)
      .eq('slot_key', slot);
    throw new Error(`bell not saved: ${bellError.message}`);
  }
  console.log(
    `[reconnect-reminders] ${row.id} (account ${row.account_id}): reminded for ${slot}`
  );
  return 'sent';
}
