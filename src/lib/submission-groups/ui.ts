/**
 * Submission groups screens (module 018a): the pure decisions behind
 * /submission-groups and /submission-groups/[id]. Client-safe: it imports
 * only the pure rules, never the store or the gateway.
 */
import { SEND_UNCONFIRMED } from '@/lib/groups/unconfirmed-sends';
import { canSendMessages, isAccountRole } from '@/lib/auth/roles';
import { caseStatusView, contactPersonLine } from '@/lib/cases/ui';
import type { ToSubmitReminder } from '@/lib/staff-alerts/reminder-line';

import {
  prefixMessage,
  ROLE_LABELS,
  SEND_NOT_STORED,
  SEND_NUMBER_DOWN,
  STAFF_LABELS,
  isArchiveRole,
  isStaffLabel,
  type GroupRole,
  type OwnNumberUse,
  type StaffLabel,
} from './rules';
import { createWaits } from './wa-errors';

export { STAFF_LABELS, type StaffLabel };

export type SgStatus = 'ACTIVE' | 'ENDED';

/** Migration 136: 'none' is a submission recorded without a WhatsApp group. */
export type SgWaMode = 'group' | 'none';

/** A missing or unknown value is 'group': older payloads predate 136. */
export function waModeOf(v: { wa_mode?: unknown }): SgWaMode {
  return v.wa_mode === 'none' ? 'none' : 'group';
}

/** One row of GET /api/submission-groups. */
export interface SgListItem {
  id: string;
  submission_ref: string;
  subject: string | null;
  /** 141: the company the tracker sent; absent on older payloads. */
  customer_name?: string | null;
  /** The tracker's own status word, untranslated. */
  submission_status?: string | null;
  /** The case's bank; null or absent (older payloads) shows none. */
  bank?: { code: string; name: string } | null;
  status: SgStatus;
  contact: { id: string; name: string | null; phone: string | null } | null;
  channel: { id: string; label: string | null } | null;
  my_label: StaffLabel | null;
  last_activity_at: string | null;
  created_at: string;
  ended_at: string | null;
  end_reason: string | null;
  /** Absent on payloads from before 136; read it through `waModeOf`. */
  wa_mode?: SgWaMode;
  pending: boolean;
  archive: boolean;
  /** 173: the caller's unread messages; absent on older payloads. */
  unread?: number;
  /** 174: absent on older payloads, which read as 'unknown'. */
  customer_membership?: 'unknown' | 'joined' | 'absent';
  /** 422: when the bank approved it while ACTIVE; absent on older payloads. */
  approved_at?: string | null;
}

/**
 * 422: the "Not funded" tag. Approved by the bank and still ACTIVE, so
 * waiting for Funded or Unfunded from the tracker (which end the group).
 * An ENDED group, or one never approved while ACTIVE, shows none.
 */
export function notFundedTag(
  g: Pick<SgListItem, 'status' | 'approved_at'>
): boolean {
  return g.status === 'ACTIVE' && !!g.approved_at;
}

/** 174: the warning chip. Only a known absence on a live WhatsApp group; 'unknown' shows nothing. */
export function customerNotInGroup(
  g: Pick<SgListItem, 'status' | 'wa_mode' | 'customer_membership'>
): boolean {
  return (
    g.customer_membership === 'absent' &&
    g.status === 'ACTIVE' &&
    waModeOf(g) === 'group'
  );
}

export interface SgGroup extends SgListItem {
  coordinator_phone: string | null;
  /** 142: every coordinator number in the group (the request's and the bank's), deduped. */
  coordinator_phones?: string[];
  invite_link: string | null;
  wa_group_id: string | null;
  wa_create_error: string | null;
  wa_close_error: string | null;
  wa_closed_at: string | null;
  invite_sent_at: string | null;
  invite_send_error: string | null;
}

export interface SgAccess {
  user_id: string;
  name: string | null;
  label: StaffLabel;
  added_at: string;
}

export type SgSendStatus = 'pending' | 'sent' | 'blocked' | 'failed';

export interface SgMessage {
  id: string;
  direction: 'in' | 'out';
  sender_user_id: string | null;
  sender_name: string | null;
  sender_wa_id: string | null;
  sender_kind: 'customer' | 'coordinator' | 'other' | null;
  body: string | null;
  prefixed_body: string | null;
  send_status: SgSendStatus | null;
  /** 170: an automatic message (welcome, tracker update); no staff sender. */
  system_kind?: 'welcome' | 'status_update' | null;
  post_end: boolean;
  type: string | null;
  media: unknown;
  /** When it was sent, on a message that reached the CRM late. */
  sent_at?: string | null;
  created_at: string;
}

/** GET /api/submission-groups/[id]. */
export interface SgDetail {
  group: SgGroup;
  access: SgAccess[];
  /** The newest page, oldest first. */
  messages: SgMessage[];
  has_more: boolean;
  /** Where the page before this one starts, for `?before=`. */
  older_cursor: string | null;
  archive_available: boolean;
  can_send: boolean;
  can_manage: boolean;
  /** 352: the label a send is prefixed with (staff label, or owner/admin); null when it cannot send. */
  send_label?: GroupRole | null;
  /** The group's WhatsApp number is known to be disconnected; absent on older payloads. */
  number_down?: boolean;
  /** A colleague's connected number is in the group: what people write shows while the group's own is down. */
  phone_in_group?: boolean;
  /** Whether the caller's messages go out from their own WhatsApp number; absent on older payloads. */
  own_number?: OwnNumberUse;
  /** The group's case, or null when none was opened yet. */
  caseId: string | null;
  /** The days staff were reminded that the case waits in To submit (442). */
  reminders: ToSubmitReminder[];
}

/** GET /api/submission-groups/[id]?before=<older_cursor>. */
export interface SgOlderPage extends Pick<
  SgDetail,
  'messages' | 'has_more' | 'older_cursor'
> {
  status: SgGroup['status'];
}

/** The list's tabs; 'waiting' is the one called "Funded or unfunded". */
export type SgTab = 'active' | 'waiting' | 'ended';

/** What the tabs say while they are not open; told with every first page. */
export interface SgTabs {
  /** The groups under "Funded or unfunded", by the search and the bank. */
  waiting: string[];
  /** The groups with unread messages, by the same; an ended one counts too. */
  unread: string[];
}

export interface SgListPage {
  groups: SgListItem[];
  /** 308: ENDED groups with a customer's new message; absent for none. */
  ended_unread?: SgListItem[];
  /** Absent on a later page, and when it could not be read. */
  tabs?: SgTabs;
  next_cursor: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null;

/** The list response, tolerant of a missing or malformed body. */
export function parseSgList(json: unknown): SgListPage {
  if (!isObj(json)) return { groups: [], next_cursor: null };
  const items = (list: unknown) =>
    Array.isArray(list)
      ? (
          list.filter(
            (g) => isObj(g) && typeof g.id === 'string'
          ) as SgListItem[]
        ).map((g) => ({ ...g, wa_mode: waModeOf(g) }))
      : [];
  const groups = items(json.groups);
  const endedUnread = items(json.ended_unread);
  const ids = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter(
      (id): id is string => typeof id === 'string'
    );
  const next =
    typeof json.next_cursor === 'string' && json.next_cursor
      ? json.next_cursor
      : null;
  return {
    groups,
    ...(endedUnread.length ? { ended_unread: endedUnread } : {}),
    ...(isObj(json.tabs)
      ? {
          tabs: {
            waiting: ids(json.tabs.waiting),
            unread: ids(json.tabs.unread),
          },
        }
      : {}),
    next_cursor: next,
  };
}

/**
 * What each tab asks for. An approved group is still ACTIVE: Funded or
 * Unfunded is what ends it.
 */
const TAB_QUERY: Record<SgTab, Record<string, string>> = {
  active: { status: 'active', approved: 'no' },
  waiting: { status: 'active', approved: 'yes' },
  ended: { status: 'ended' },
};

/** The list URL for one tab, search, bank filter and page. */
export function listUrl(
  tab: SgTab,
  q: string,
  cursor: string | null,
  { bank = null, limit = 30 }: { bank?: string | null; limit?: number } = {}
): string {
  const qs = new URLSearchParams({ ...TAB_QUERY[tab], limit: String(limit) });
  const query = q.trim();
  if (query) qs.set('q', query);
  if (cursor) qs.set('cursor', cursor);
  if (bank) qs.set('bank', bank);
  return `/api/submission-groups?${qs}`;
}

/** Appends a next page, keeping one row per id (a row can shift pages). */
export function appendPage(
  current: readonly SgListItem[],
  next: readonly SgListItem[]
): SgListItem[] {
  const seen = new Set(current.map((g) => g.id));
  return [...current, ...next.filter((g) => !seen.has(g.id))];
}

/**
 * A refresh's fresh first page over what is already loaded. A refresh
 * restarts from page one; replacing the list would drop every row the
 * reader scrolled to. With more than one page loaded, the fresh page wins
 * for everything it covers (moved, new and removed rows), the old rows
 * past its last row stay, and the old `next` cursor is kept. With one page
 * loaded, or a fresh page that is the whole list, the fresh page replaces.
 * `waiting` (the fresh answer's) says which of the old rows have gone over
 * to another tab since: approved, or no longer waiting.
 */
export function mergeFirstPage(
  old: { groups: readonly SgListItem[]; next: string | null },
  fresh: { groups: readonly SgListItem[]; next: string | null },
  tab: SgTab,
  waiting: readonly string[] | null = null
): { groups: SgListItem[]; next: string | null } {
  const last = fresh.groups[fresh.groups.length - 1];
  if (
    !fresh.next ||
    !old.next ||
    !last ||
    old.groups.length <= fresh.groups.length
  )
    return { groups: [...fresh.groups], next: fresh.next };
  const at = (g: SgListItem) =>
    (tab === 'ended' ? g.ended_at : g.last_activity_at) ?? '';
  const after = (g: SgListItem) =>
    at(g) < at(last) || (at(g) === at(last) && g.id < last.id);
  const seen = new Set(fresh.groups.map((g) => g.id));
  const moved = new Set(waiting);
  const stays = (g: SgListItem) =>
    !waiting || tab === 'ended' || moved.has(g.id) === (tab === 'waiting');
  return {
    groups: [
      ...fresh.groups,
      ...old.groups.filter((g) => !seen.has(g.id) && after(g) && stays(g)),
    ],
    next: old.next,
  };
}

export type BubbleKind = 'staff' | 'customer' | 'coordinator' | 'other';

/** Which bubble a message gets: ours (staff), the customer, the coordinator's own phone, anyone else. */
export function bubbleKind(
  m: Pick<SgMessage, 'direction' | 'sender_kind'>
): BubbleKind {
  if (m.direction === 'out') return 'staff';
  if (m.sender_kind === 'customer') return 'customer';
  if (m.sender_kind === 'coordinator') return 'coordinator';
  return 'other';
}

/**
 * An automatic message (170). The archive read has no `system_kind`, but
 * 170's CHECK makes every other outgoing row name its staff sender, so an
 * outgoing row without one is automatic there too.
 */
export function isAutomatic(
  m: Pick<SgMessage, 'direction' | 'sender_user_id' | 'system_kind'>
): boolean {
  return !!m.system_kind || (m.direction === 'out' && !m.sender_user_id);
}

/** The send status shown under a staff bubble; inbound messages have none. */
export function sendStatusOf(
  m: Pick<SgMessage, 'direction' | 'send_status'>
): SgSendStatus | null {
  if (m.direction !== 'out') return null;
  return m.send_status ?? 'pending';
}

/**
 * The "Name (Label)" a staff bubble is headed with: the prefix of what
 * WhatsApp actually received when the stored prefixed body carries the
 * body, else the stored sender name.
 */
export function staffSenderLine(
  m: Pick<SgMessage, 'body' | 'prefixed_body' | 'sender_name'>
): string | null {
  const body = m.body ?? '';
  const full = m.prefixed_body ?? '';
  if (full.length > body.length && full.endsWith(body)) {
    const head = full
      .slice(0, full.length - body.length)
      .replace(/:\s*$/, '')
      .trim();
    if (head) return head;
  }
  return m.sender_name?.trim() || null;
}

/**
 * The header's "You: …" chip: the caller's list label, else (352)
 * 'manager' for an unlisted owner/admin who sends to the group. A key of
 * SubmissionGroups.labels; null shows no chip.
 */
export function youChipLabel(
  myLabel: StaffLabel | null,
  sendLabel: GroupRole | null | undefined
): StaffLabel | 'manager' | null {
  if (myLabel) return myLabel;
  return sendLabel && isArchiveRole(sendLabel) ? 'manager' : null;
}

/**
 * The composer's "Sent as" preview — exactly the prefix the server puts
 * in front of the text (the label stays English: it is what the
 * customer reads in WhatsApp). Null when it cannot be known.
 */
export function sentAsPreview(
  name: string | null | undefined,
  label: GroupRole | null | undefined
): string | null {
  if (!name || !name.trim() || !label) return null;
  if (!isStaffLabel(label) && !isArchiveRole(label)) return null;
  return prefixMessage(name, ROLE_LABELS[label], '').replace(/: $/, '');
}

/**
 * What stands above the composer: the number a message goes out from, or the
 * name it carries. Only the send asks the phone whether it is in the group, so
 * `maybeOwnNumber` names both ways as long as the group's number could send it
 * instead, and `needsOwnNumber` says what a send needs, not that it fails.
 */
export type ComposerNotice =
  | { key: 'fromOwnNumber' }
  | { key: 'needsOwnNumber' }
  | { key: 'maybeOwnNumber'; who: string }
  | { key: 'sentAs'; who: string };

export function composerNotice(
  detail: Pick<SgDetail, 'group' | 'send_label' | 'number_down' | 'own_number'>,
  myName: string | null | undefined
): ComposerNotice | null {
  const own = detail.own_number === 'yes';
  if (detail.number_down && detail.group.wa_group_id)
    return { key: own ? 'fromOwnNumber' : 'needsOwnNumber' };
  const who = sentAsPreview(myName, detail.send_label ?? detail.group.my_label);
  if (who === null) return null;
  return {
    key: own || detail.own_number === 'maybe' ? 'maybeOwnNumber' : 'sentAs',
    who,
  };
}

export type EndReasonView =
  | { key: 'finalStatus'; status: string }
  | { key: 'idle' }
  | { key: 'manual' }
  | { key: 'other'; raw: string }
  | { key: 'none' };

/** end_reason as written by the service: FINAL_STATUS:<status>, IDLE, MANUAL. */
export function endReasonView(
  reason: string | null | undefined
): EndReasonView {
  const r = (reason ?? '').trim();
  if (!r) return { key: 'none' };
  if (r.startsWith('FINAL_STATUS:'))
    return { key: 'finalStatus', status: r.slice('FINAL_STATUS:'.length) };
  if (r === 'IDLE') return { key: 'idle' };
  if (r === 'MANUAL') return { key: 'manual' };
  return { key: 'other', raw: r };
}

export type SendErrorKey =
  | 'optedOut'
  | 'doNotContact'
  | 'blocked'
  | 'notReady'
  | 'notAllowed'
  | 'notFound'
  | 'rateLimited'
  | 'gateway'
  | 'numberDown'
  | 'notStored'
  | 'maybeSent'
  | 'tooLong'
  | 'unknown';

/** A failed POST /messages, as the toast's message key. */
export function sendErrorKey(
  status: number,
  reason?: string | null,
  code?: string | null
): SendErrorKey {
  if (status === 409) {
    if (reason === 'opted_out') return 'optedOut';
    if (reason === 'do_not_contact') return 'doNotContact';
    return reason ? 'blocked' : 'notReady';
  }
  if (status === 429) return 'rateLimited';
  if (status === 502) {
    if (code === SEND_UNCONFIRMED) return 'maybeSent';
    return code === SEND_NUMBER_DOWN ? 'numberDown' : 'gateway';
  }
  if (code === SEND_NOT_STORED) return 'notStored';
  if (status === 403) return 'notAllowed';
  if (status === 404) return 'notFound';
  if (status === 400 || status === 413) return 'tooLong';
  return 'unknown';
}

/**
 * A refused POST /messages: whether the composer keeps it as sent (false
 * gives the words back and deletes an upload), and the toast. A stored row
 * points at an attachment's file, so a file is only deleted when the log
 * says there is none. `body` is null when a proxy answered for the app
 * (nginx's own 502 while the app restarts), and then only the log (`stored`;
 * null when it cannot be read) says whether WhatsApp was asked.
 */
export async function refusedSendOutcome(
  answer: {
    status: number;
    body: { error?: unknown; reason?: string; code?: string } | null;
    media: boolean;
  },
  stored: () => Promise<boolean | null>
): Promise<{ kept: boolean; toast: SendErrorKey }> {
  const { status, body, media } = answer;
  const toast = sendErrorKey(status, body?.reason, body?.code);
  // The consent block's row is stored; every other 4xx stores nothing.
  if (status === 409 && body?.reason !== undefined)
    return { kept: true, toast };
  if (status < 502) return { kept: false, toast };
  // WhatsApp may hold it, and its row is stored: never given back.
  if (body?.code === SEND_UNCONFIRMED) return { kept: true, toast };
  // Nothing went out; the row can still exist if only its answer was lost.
  if (body?.code === SEND_NOT_STORED)
    return { kept: media && (await stored()) !== false, toast };
  const row = await stored();
  // Our own 502 stored its row before it asked WhatsApp.
  if (typeof body?.error === 'string')
    return { kept: row ?? (media || status === 502), toast };
  return {
    kept: row ?? media,
    toast: row === false ? 'unknown' : 'maybeSent',
  };
}

/**
 * After a send nobody answered for (a dropped connection, a proxy's 5xx):
 * whether its row is in the log. The row is stored before WhatsApp is
 * asked, so without a new one of this person's nothing can have gone out.
 */
export function ownSendStored(
  before: readonly SgMessage[],
  after: readonly SgMessage[],
  userId: string | null
): boolean {
  const known = new Set(before.map((m) => m.id));
  return after.some(
    (m) =>
      m.direction === 'out' &&
      !m.system_kind &&
      m.sender_user_id === userId &&
      !known.has(m.id)
  );
}

/** What an admin's End answers, as the toast's message key (the service's EndResult). */
export function endToastKey(
  r: { closed?: boolean; closeDeferred?: boolean; closeError?: unknown } | null
): 'endDone' | 'endCloseDeferred' | 'endCloseFailed' {
  if (r?.closed) return 'endDone';
  if (r?.closeError) return 'endCloseFailed';
  return r?.closeDeferred ? 'endCloseDeferred' : 'endDone';
}

/** What an admin's Retry answers, as the toast's message key. */
export function retryToastKey(
  status: number,
  r: { pending?: boolean; code?: unknown } | null
):
  | 'retryDone'
  | 'retryPending'
  | 'retryFailed'
  | 'banners.numberRemoved'
  | 'banners.contactRemoved' {
  if (status === 409 && r?.code === 'number_removed')
    return 'banners.numberRemoved';
  if (status === 409 && r?.code === 'contact_removed')
    return 'banners.contactRemoved';
  if (status < 200 || status > 299) return 'retryFailed';
  return r?.pending ? 'retryPending' : 'retryDone';
}

export type BannerKey =
  | 'numberDown'
  | 'numberDownCovered'
  | 'waitingForNumber'
  | 'noWhatsapp'
  | 'pending'
  | 'createError'
  | 'closeError'
  | 'stillOpen'
  | 'numberRemoved'
  | 'contactRemoved';

/** The notices above a group's chat, most urgent first; `number` is what `SgDetail` says of the group's number. */
export function groupBanners(
  g: SgGroup,
  number: Pick<SgDetail, 'number_down' | 'phone_in_group'> = {}
): BannerKey[] {
  const numberDown = number.number_down === true;
  const out: BannerKey[] = [];
  if (numberDown && g.status === 'ACTIVE')
    out.push(
      !g.wa_group_id
        ? 'waitingForNumber'
        : number.phone_in_group
          ? 'numberDownCovered'
          : 'numberDown'
    );
  // 'none': no group and no hosting number by design, so neither the
  // pending nor the number-removed notice applies.
  const noGroup = waModeOf(g) === 'none';
  if (noGroup) out.push('noWhatsapp');
  if (g.status === 'ACTIVE' && !noGroup) {
    // 457: a create waiting for its number has not failed.
    if (g.wa_create_error && !createWaits(g.wa_create_error))
      out.push('createError');
    else if ((g.pending || !g.wa_group_id) && !numberDown) out.push('pending');
  }
  // closeError says it is still open and why; stillOpen is a close not tried
  // or put off (a pending send, the close hold, a disconnected number).
  if (g.status === 'ENDED' && !g.wa_closed_at) {
    if (g.wa_close_error) out.push('closeError');
    else if (g.wa_group_id && !noGroup) out.push('stillOpen');
  }
  if (!g.channel && !noGroup) out.push('numberRemoved');
  if (!g.contact) out.push('contactRemoved');
  return out;
}

/**
 * The 1:1 invite link's outcome (migration 118). A send that went out is
 * shown even if a later attempt failed: the customer has the link.
 */
/** 142: the coordinator numbers to show, the request's first, each once (older payloads carry only coordinator_phone). */
export function coordinatorPhonesOf(
  g: Pick<SgGroup, 'coordinator_phone' | 'coordinator_phones'>
): string[] {
  const out: string[] = [];
  for (const p of [g.coordinator_phone, ...(g.coordinator_phones ?? [])])
    if (p && !out.includes(p)) out.push(p);
  return out;
}

export function inviteNotice(
  g: SgGroup
): { key: 'sent'; at: string } | { key: 'failed' } | null {
  if (g.invite_sent_at) return { key: 'sent', at: g.invite_sent_at };
  if (g.invite_send_error) return { key: 'failed' };
  return null;
}

/**
 * Resend invite is offered on an ACTIVE group whose WhatsApp group exists and
 * still has its number and contact. Consent and the 10-minute limit are the
 * route's to refuse: the page knows neither.
 */
export function canResendInvite(g: SgGroup): boolean {
  return (
    waModeOf(g) === 'group' &&
    g.status === 'ACTIVE' &&
    !!g.wa_group_id &&
    !!g.channel &&
    !!g.contact &&
    g.customer_membership !== 'joined'
  );
}

/**
 * 211: Add number is offered on an ACTIVE group's WhatsApp group that
 * exists on a connected number (the customer need not be in it).
 */
export function canAddNumber(g: SgGroup): boolean {
  return (
    waModeOf(g) === 'group' &&
    g.status === 'ACTIVE' &&
    !!g.wa_group_id &&
    !!g.channel
  );
}

/**
 * Retry create is offered while an ACTIVE group has no WhatsApp group yet and
 * its create failed; not while it waits for its number (457): the cron makes
 * that one by itself.
 */
export function canRetryCreate(g: SgGroup): boolean {
  return (
    waModeOf(g) === 'group' &&
    g.status === 'ACTIVE' &&
    !g.wa_group_id &&
    !!g.wa_create_error &&
    !createWaits(g.wa_create_error)
  );
}

/**
 * Staff an admin may add to the list: live agents and up (the same rule
 * as the groups managers picker), not already on it, by name.
 */
export function addableStaff(
  members: ReadonlyArray<{
    user_id: string;
    full_name?: string | null;
    email?: string | null;
    account_role?: string | null;
    deactivated_at?: string | null;
  }>,
  onList: ReadonlyArray<{ user_id: string }>
): Array<{ id: string; name: string }> {
  const taken = new Set(onList.map((a) => a.user_id));
  return members
    .filter(
      (p) =>
        !taken.has(p.user_id) &&
        p.deactivated_at == null &&
        isAccountRole(p.account_role) &&
        canSendMessages(p.account_role)
    )
    .map((p) => ({
      id: p.user_id,
      name: p.full_name?.trim() || p.email?.trim() || p.user_id,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Where a group's read marker stands. `sg_mark_read` also clears the
 * customer's bell, so a read only happens with the page on screen: one
 * that falls due while it is hidden stays owed until it is shown again.
 */
export function settleRead(
  owed: boolean,
  visible: boolean
): { mark: boolean; owed: boolean } {
  return visible ? { mark: owed, owed: false } : { mark: false, owed };
}

type Named = Pick<SgListItem, 'customer_name' | 'contact'>;

/**
 * What a group is called on screen: the company the tracker sent (141),
 * else the CRM contact's name, else its phone. Null when none is known.
 */
export function groupTitle(g: Named): string | null {
  return (
    g.customer_name?.trim() ||
    g.contact?.name?.trim() ||
    g.contact?.phone?.trim() ||
    null
  );
}

/** The bank tag's text: the bank's name, else its code; null for none. */
export function bankName(g: Pick<SgListItem, 'bank'>): string | null {
  return g.bank?.name?.trim() || g.bank?.code?.trim() || null;
}

/** The contact person under the title, or null when it adds nothing. */
export function groupContactName(g: Named): string | null {
  return contactPersonLine(groupTitle(g), g.contact?.name ?? null);
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A submission ref as a short code: a UUID's first 8 characters, else the ref. */
export function shortRef(ref: string): string {
  const r = ref.trim();
  return UUID_RE.test(r) ? r.slice(0, 8) : r;
}

/** Up to two initials of a name (letters or digits), for an avatar. */
export function initialsOf(name: string | null | undefined): string {
  const words = (name ?? '')
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  if (!words.length) return '?';
  const pick = words.length === 1 ? [words[0]] : [words[0], words[1]];
  return pick
    .map((w) => [...w][0])
    .join('')
    .toLocaleUpperCase();
}

/** Avatar colours, each with its dark-mode pair. */
export const AVATAR_TONES: readonly string[] = [
  'bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200',
  'bg-violet-100 text-violet-800 dark:bg-violet-900/50 dark:text-violet-200',
  'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200',
  'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200',
  'bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200',
  'bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-200',
  'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/50 dark:text-indigo-200',
  'bg-orange-100 text-orange-800 dark:bg-orange-900/50 dark:text-orange-200',
];

/** The same name always gets the same avatar colour. */
export function avatarTone(name: string | null | undefined): string {
  const key = (name ?? '').trim().toLocaleLowerCase();
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return AVATAR_TONES[h % AVATAR_TONES.length];
}

/**
 * The tracker status chip: the status word for word, coloured as the
 * case screens colour it (`caseStatusView`). Null when none was sent.
 */
export function trackerStatusChip(
  status: string | null | undefined
): { text: string; chipClass: string } | null {
  if (!status?.trim()) return null;
  return caseStatusView({ stage: '', submissionStatus: status });
}

/** An inbound sender's WhatsApp id (`9715…@c.us`) as a phone, `+9715…`. */
export function waIdPhone(id: string | null | undefined): string | null {
  const digits = (id ?? '').split('@')[0].replace(/\D/g, '');
  return digits ? `+${digits}` : null;
}

/** A row's unread badge text; null when there is nothing to show. */
export function unreadBadgeText(unread: number | undefined): string | null {
  if (!unread || unread <= 0) return null;
  return unread > 99 ? '99+' : String(unread);
}

/** The rows with the given groups' unread counts cleared. */
export function clearUnread<T extends { id: string; unread?: number }>(
  groups: readonly T[],
  ids: ReadonlySet<string>
): T[] {
  return groups.map((g) => (ids.has(g.id) ? { ...g, unread: 0 } : g));
}

/** The tab a group is listed on. */
export function tabOfGroup(g: {
  status: string;
  approved_at: string | null;
}): SgTab {
  if (g.status !== 'ACTIVE') return 'ended';
  return g.approved_at ? 'waiting' : 'active';
}

/** What the tabs say, with the given groups read. */
export function tabsAfterReads(
  tabs: SgTabs | null | undefined,
  read: ReadonlySet<string>
): SgTabs | null {
  if (!tabs) return null;
  return { ...tabs, unread: tabs.unread.filter((id) => !read.has(id)) };
}

/**
 * Whether a tab holds unread messages. An ended group with new ones is
 * listed on Active (308), so that is the tab that says so.
 */
export function unreadOn(tab: 'active' | 'waiting', tabs: SgTabs | null) {
  const waiting = new Set(tabs?.waiting);
  return !!tabs?.unread.some((id) => waiting.has(id) === (tab === 'waiting'));
}

/** A page's two lists, with the groups read since it was asked for. */
export function pageAfterReads(
  page: SgListPage,
  read: ReadonlySet<string>
): { groups: SgListItem[]; endedUnread: SgListItem[] } {
  return {
    groups: clearUnread(page.groups, read),
    endedUnread: clearUnread(page.ended_unread ?? [], read),
  };
}

/** "My groups": the rows the caller holds a label on. */
export function onlyMine(groups: readonly SgListItem[]): SgListItem[] {
  return groups.filter((g) => g.my_label !== null);
}

/**
 * The toast for what happened to a person's saved WhatsApp number when
 * access was given or removed (219); null when there is nothing to say. With
 * no saved number an addition is quiet (they send from the app), a removal is
 * not: their phone may still be in the WhatsApp group (299).
 */
export function staffNumberNote(
  number: { status?: string; reason?: string } | null | undefined,
  change: 'give' | 'remove'
) {
  switch (number?.status) {
    case 'added':
      return { tone: 'success', key: 'numberAdded' } as const;
    case 'removed':
      return { tone: 'success', key: 'numberRemoved' } as const;
    case 'refused':
      return { tone: 'warning', key: 'numberRefused' } as const;
    case 'failed':
      return number.reason === 'number_unconfirmed'
        ? ({ tone: 'warning', key: 'numberUnconfirmed' } as const)
        : ({ tone: 'warning', key: 'numberFailed' } as const);
    case 'none':
      return change === 'remove' && number.reason === 'no_saved_number'
        ? ({ tone: 'warning', key: 'numberUnknown' } as const)
        : null;
    default:
      return null;
  }
}

/**
 * The refusal codes the invite and add-number routes answer beside their
 * English `error`. Each has a line in `SubmissionGroups.refusals`, so the
 * screen words it in the reader's language and never shows server text.
 */
export const SG_REFUSAL_CODES = [
  'not_found',
  'not_active',
  'not_allowed',
  'no_whatsapp',
  'no_group_yet',
  'detached',
  'bad_phone',
  'own_number',
  'opted_out',
  'do_not_contact',
  'no_phone',
  'already_joined',
  'in_progress',
  'too_many',
  'too_soon',
  'unknown',
] as const;
export type SgRefusalCode = (typeof SG_REFUSAL_CODES)[number];

/** The answer's refusal code, or null for none or one this build does not know. */
export function refusalCode(
  body: { code?: unknown } | null | undefined
): SgRefusalCode | null {
  return (SG_REFUSAL_CODES as readonly unknown[]).includes(body?.code)
    ? (body?.code as SgRefusalCode)
    : null;
}

/**
 * What the add-number dialog says of a refusal: a known refusal code, or
 * one of its generic keys. No answer at all is a proxy's (the app
 * restarting), and a 5xx of that kind may have come after the add.
 */
export function addNumberFailure(
  status: number,
  body: { error?: unknown; code?: unknown } | null
):
  | { refusal: SgRefusalCode }
  // `why`: the server's own words, shown under the generic text.
  | { key: 'failed' | 'maybeAdded'; why?: string } {
  if (body?.code === SEND_UNCONFIRMED) return { key: 'maybeAdded' };
  const refusal = refusalCode(body);
  if (refusal) return { refusal };
  if (typeof body?.error === 'string') {
    return { key: 'failed', why: body.error };
  }
  return { key: status >= 500 ? 'maybeAdded' : 'failed' };
}
