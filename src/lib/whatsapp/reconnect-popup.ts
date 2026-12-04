// ============================================================
// The "Your WhatsApp is disconnected" pop-up over the dashboard
// (components/whatsapp/reconnect-reminder-popup.tsx).
//
// The cron (reconnect-reminders.ts, 391) rings a personal number's
// holder at 10:00 and 15:00 while it stays down. A bell is easy to
// miss, so an UNREAD reminder also opens a card in the middle of the
// screen. Which one, and whether at all, is decided here so it can be
// tested without a DOM:
//  - only unread `whatsapp_reconnect_reminder` rows of the ACTIVE
//    workspace (the bell holds every live workspace's rows; Settings →
//    Profile and the number's status both answer for the active one);
//  - one card at a time, the newest; answering it marks every older
//    unread reminder of that workspace read too;
//  - never on Settings → Profile, where the My WhatsApp card already is;
//  - never once the number is linked again: a reminder read late must
//    not claim a reconnected phone is down. Until that is known, wait;
//    when it cannot be read, remind (a hint shown in error is cheap, a
//    missed one leaves the number down).
// ============================================================

import type { Notification, NotificationType } from '@/types';
import type { NotificationChange } from '@/lib/notifications/store';

// reconnect-reminders.ts's RECONNECT_REMINDER_TYPE, restated: importing
// it would pull the server-side channel probes into the client bundle.
const RECONNECT_REMINDER_TYPE: NotificationType = 'whatsapp_reconnect_reminder';

/** The My WhatsApp card's anchor in Settings → Profile. */
export const MY_WHATSAPP_ANCHOR = 'my-whatsapp';

/** Where "Reconnect now" goes: the QR on the person's profile tab. */
export const RECONNECT_HREF = `/settings?tab=profile#${MY_WHATSAPP_ANCHOR}`;

/** The first unread reminders read on load; more than this is a backlog. */
export const RECONNECT_SEED_LIMIT = 20;

/**
 * What is known of the active workspace's own number: still being read,
 * not linked, linked, or the read failed.
 */
export type NumberState = 'checking' | 'down' | 'linked' | 'unknown';

export interface ReconnectPopupContext {
  activeWorkspaceId: string | null;
  pathname: string;
  /** The raw `?tab=` value. */
  tab: string | null;
  numberState: NumberState;
}

function isUnreadReminder(n: Partial<Notification>): boolean {
  return n.type === RECONNECT_REMINDER_TYPE && !n.read_at;
}

/** Newest first, ties by id, as the bell orders them. */
function newestFirst(a: Notification, b: Notification): number {
  if (a.created_at !== b.created_at) {
    return a.created_at < b.created_at ? 1 : -1;
  }
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** Settings → Profile, where the My WhatsApp card itself is on screen. */
export function onMyWhatsAppTab(pathname: string, tab: string | null): boolean {
  return pathname === '/settings' && tab === 'profile';
}

/** The unread reminders of one workspace, newest first. */
export function unreadReminders(
  rows: readonly Notification[],
  accountId: string | null
): Notification[] {
  if (!accountId) return [];
  return rows
    .filter((n) => n.account_id === accountId && isUnreadReminder(n))
    .sort(newestFirst);
}

/**
 * The reminder a card is open for (and is waiting to be read for), before
 * the page and the number's state are considered: the newest unread one
 * of the active workspace.
 */
export function pendingReminder(
  rows: readonly Notification[],
  activeWorkspaceId: string | null
): Notification | null {
  return unreadReminders(rows, activeWorkspaceId)[0] ?? null;
}

/** The reminder to show a card for now, or null for none. */
export function reconnectPopup(
  rows: readonly Notification[],
  ctx: ReconnectPopupContext
): Notification | null {
  if (onMyWhatsAppTab(ctx.pathname, ctx.tab)) return null;
  if (ctx.numberState === 'checking' || ctx.numberState === 'linked') {
    return null;
  }
  return pendingReminder(rows, ctx.activeWorkspaceId);
}

/**
 * The ids answering `shown` marks read: it and every older unread
 * reminder of its workspace, so the next one does not pop up behind it.
 * A newer one (arrived while the card was open) stays.
 */
export function remindersAnswered(
  rows: readonly Notification[],
  shown: Notification
): string[] {
  return unreadReminders(rows, shown.account_id)
    .filter((n) => newestFirst(n, shown) >= 0)
    .map((n) => n.id);
}

/**
 * The held unread reminders after a realtime change to the bell: a new
 * unread one joins, one read (here, on the bell, on another tab or
 * device) or deleted leaves. Other types pass by.
 */
export function applyReminderChange(
  rows: readonly Notification[],
  change: NotificationChange
): readonly Notification[] {
  const id = change.row.id;
  if (!id) return rows;
  const without = rows.filter((n) => n.id !== id);
  if (change.type === 'delete') {
    return without.length === rows.length ? rows : without;
  }
  const row = change.row;
  if (!isUnreadReminder(row)) {
    return without.length === rows.length ? rows : without;
  }
  return [...without, row];
}

/**
 * The reminder's number as the bell names it (`<label> (…1234)`, from
 * the server's English title), with any long run of digits cut to its
 * last four: the card never shows a whole phone number. Empty when the
 * title does not carry one.
 */
export function reminderNumberName(n: Pick<Notification, 'title'>): string {
  const prefix = 'Reconnect your WhatsApp ';
  const raw = n.title.startsWith(prefix)
    ? n.title.slice(prefix.length).trim()
    : '';
  return raw.replace(/\+?\d[\d\s().-]{5,}\d/g, (run) => {
    const digits = run.replace(/\D/g, '');
    return digits.length > 4 ? `…${digits.slice(-4)}` : run;
  });
}
