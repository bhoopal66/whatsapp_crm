/**
 * Submission Group rules (pure; module 018a). One WhatsApp group per
 * submitted case, hosted by one company number; staff reach it through a
 * per-group access list and write from the CRM, every outgoing message
 * prefixed with the sender's name and label.
 *
 * Mirrors sg_rule_can_read (115) / sg_can_send (352) — change one,
 * change both:
 *   ACTIVE: read ⇔ owner/admin of the account, or on the open access list
 *           with a staff label. Send ⇔ the same: owner/admin of the
 *           account (live, listed or not), or on the open list.
 *   ENDED : read ⇔ owner/admin, or a coordinator / team_lead who was on the
 *           list at the end with that label, while
 *           now < endedAt + windowDays × 24 h (default 60). Agents never.
 *           Only through the audited sg_read_archive. Nobody sends.
 * A group ends when its submission reaches a final status, or (if idleDays
 * is set) after idleDays without activity.
 */
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';

export type StaffLabel = 'agent' | 'coordinator' | 'team_lead';
export type ArchiveRole = 'owner' | 'admin';
/** A role as SQL resolves it for one user and group: the account role for owner/admin, else the access label. */
export type GroupRole = StaffLabel | ArchiveRole;
export type GroupStatus = 'ACTIVE' | 'ENDED';

export const STAFF_LABELS: readonly StaffLabel[] = [
  'agent',
  'coordinator',
  'team_lead',
];
export const ARCHIVE_ROLES: readonly ArchiveRole[] = ['owner', 'admin'];
/** Labels that keep reading an ENDED group during the supervisor window. */
export const SUPERVISOR_LABELS: readonly StaffLabel[] = [
  'coordinator',
  'team_lead',
];
/**
 * The prefix label of an owner/admin who is not on the group's list (352).
 * One label for both (the user's choice, 2026-11-28): the customer reads a
 * manager, not the CRM's role ladder. A listed owner/admin keeps the list
 * label.
 */
export const MANAGER_LABEL = 'Manager';
/** The text in the message prefix, "Name (Label): text". */
export const ROLE_LABELS: Record<GroupRole, string> = {
  agent: 'Agent',
  coordinator: 'Coordinator',
  team_lead: 'Team Lead',
  owner: MANAGER_LABEL,
  admin: MANAGER_LABEL,
};

/** POST messages' code when it broke before its row was stored: nothing went out. */
export const SEND_NOT_STORED = 'not_stored';

/** POST messages' code when WhatsApp refused it while the group's number is disconnected. */
export const SEND_NUMBER_DOWN = 'channel_disconnected';

/**
 * Whether a person's messages go out from their own WhatsApp number
 * (own-number.ts), as far as the CRM knows: 'maybe' when that number is linked
 * and was not seen in the group.
 */
export type OwnNumberUse = 'yes' | 'maybe' | 'no';

/** Days after ended_at during which the group's coordinator / team_lead may still read it. */
export const DEFAULT_ARCHIVE_SUPERVISOR_WINDOW_DAYS = 60;

/**
 * 170's sg_close_hold(): after a final status the WhatsApp group stays open
 * this long, so the customer still gets the closing status update. The SQL
 * decides (sg_close_hold_until); this restates it, pinned by rules.test.ts.
 */
export const CLOSE_HOLD_DAYS = 2;
/** A person's Resend invite waits this long after the last one that went out: repeated sends risk the number being flagged. */
export const INVITE_RESEND_COOLDOWN_MS = 600_000;
/**
 * The stage a final Compass status closes its case at, keyed by the status
 * as case_status_key reads it (`norm` below). Mirrors the WHEN arms of
 * case_final_result_for_status (newest in migration 456), which
 * rules.test.ts reads: change one, change both. APPROVED is not final (the
 * owner's call, 2026-12-12): Funded / Unfunded close the case, and Compass's
 * TERMINATED counts as a withdrawal. 456, Compass's words of 2026-12-18:
 * APPROVED F is approved and funded, so it closes at Funded (Compass may
 * never send Funded after it); REJECTED is a decline; CANCELLED and AGENCY
 * WITHDRAWAL are withdrawals.
 */
export const FINAL_STATUS_STAGES: Readonly<Record<string, string>> = {
  FUNDED: 'Funded',
  UNFUNDED: 'Unfunded',
  DECLINED: 'Declined',
  WITHDRAWN: 'Withdrawn',
  'CUSTOMER WITHDRAWN': 'Withdrawn',
  'AGENCY WITHDRAWN': 'Withdrawn',
  TERMINATED: 'Withdrawn',
  CLOSED: 'Closed',
  'APPROVED F': 'Funded',
  REJECTED: 'Declined',
  CANCELLED: 'Withdrawn',
  CANCELED: 'Withdrawn',
  'AGENCY WITHDRAWAL': 'Withdrawn',
};
/**
 * Compass statuses that finish a submission: the group ends and the case
 * closes. The keys of FINAL_STATUS_STAGES, so the statuses of
 * case_final_result_for_status (migration 423).
 */
export const DEFAULT_FINAL_STATUSES: readonly string[] =
  Object.keys(FINAL_STATUS_STAGES);

const DAY_MS = 86_400_000;
/**
 * SQL's case_status_key (151): `_` read as a space, blanks collapsed, case
 * ignored. Only ASCII blanks, as Postgres's `[[:space:]]` and btrim: JS's
 * `\s` and trim() also take NBSP and U+FEFF, and a status final here but
 * not in SQL would end the group yet leave its case open.
 */
const norm = (s: string) =>
  s
    .replace(/_/g, ' ')
    .replace(/[\t\n\v\f\r ]+/g, ' ')
    .replace(/^ | $/g, '')
    .toUpperCase();

export function isStaffLabel(value: unknown): value is StaffLabel {
  return (STAFF_LABELS as readonly unknown[]).includes(value);
}

/** SQL's case_status_key (151) of a status: how every rule here compares one. */
export const statusKey = norm;

/**
 * The statuses that put an open case at Approved, as case_status_key reads
 * them (case_apply_submission_status, 456, which rules.test.ts reads):
 * APPROVED, which Compass sends for cases submitted before August 2026, and
 * APPROVED UF, approved and not funded yet. APPROVED F is final above.
 */
export const APPROVED_STAGE_STATUSES: readonly string[] = [
  'APPROVED',
  'APPROVED UF',
];

/** True when this status puts an open case at Approved (APPROVED_STAGE_STATUSES). */
export function putsCaseAtApproved(status: string): boolean {
  return APPROVED_STAGE_STATUSES.includes(norm(status));
}

/** The stage a final status closes its case at (FINAL_STATUS_STAGES), else null. */
export function finalStageForStatus(status: string): string | null {
  return Object.hasOwn(FINAL_STATUS_STAGES, norm(status))
    ? FINAL_STATUS_STAGES[norm(status)]
    : null;
}

export function isFinalStatus(
  status: string,
  finalList: readonly string[] = DEFAULT_FINAL_STATUSES
): boolean {
  const s = norm(status);
  return finalList.some((f) => norm(f) === s);
}

export type EndDecision = { end: false } | { end: true; reason: string };

/** FINAL_STATUS:<status> wins over IDLE. idleDays null = idle ending off. */
export function shouldEnd(input: {
  status: string;
  lastActivityAt: Date;
  idleDays: number | null;
  now: Date;
  finalList?: readonly string[];
}): EndDecision {
  if (isFinalStatus(input.status, input.finalList))
    return { end: true, reason: `FINAL_STATUS:${norm(input.status)}` };
  if (input.idleDays !== null) {
    if (!Number.isInteger(input.idleDays) || input.idleDays < 1)
      throw new RangeError(
        `idleDays must be a positive integer or null, got ${input.idleDays}`
      );
    if (
      input.now.getTime() - input.lastActivityAt.getTime() >=
      input.idleDays * DAY_MS
    )
      return { end: true, reason: 'IDLE' };
  }
  return { end: false };
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** "Ali (Agent): text". Name and label are collapsed to one line so a name cannot fake a second message. */
export function prefixMessage(
  displayName: string,
  roleLabel: string,
  text: string
): string {
  const name = oneLine(displayName);
  const label = oneLine(roleLabel);
  if (name === '') throw new RangeError('prefixMessage: displayName is empty');
  return label === '' ? `${name}: ${text}` : `${name} (${label}): ${text}`;
}

/** Configuration check (the service's constructor). canRead itself treats a negative window as closed, as SQL does. */
export function assertWindowDays(windowDays: number): void {
  if (!Number.isInteger(windowDays) || windowDays < 0)
    throw new RangeError(
      `windowDays must be a non-negative integer, got ${windowDays}`
    );
}

/**
 * ENDED-group inputs for the supervisor window, as SQL derives them:
 * onListAtEnd = an access row for this user with THIS label, added by
 * endedAt and not removed before it. Omitted: only owner/admin read.
 */
export interface EndedReadInput {
  onListAtEnd: boolean;
  endedAt: Date;
  now: Date;
  windowDays?: number;
}

/**
 * Mirrors sg_rule_can_read / sg_visible_ids. `onList` means on the open
 * list AND live staff (agent and up): SQL's sg_is_staff, so a member
 * demoted to viewer or deactivated after being listed is not onList.
 */
export function canRead(
  role: GroupRole | null,
  status: GroupStatus,
  onList: boolean,
  ended?: EndedReadInput
): boolean {
  if (role === null) return false;
  const archive = (ARCHIVE_ROLES as readonly string[]).includes(role);
  if (status === 'ACTIVE') return archive || (onList && isStaffLabel(role));
  if (status === 'ENDED') {
    if (archive) return true;
    if (!ended || !ended.onListAtEnd) return false;
    if (!(SUPERVISOR_LABELS as readonly string[]).includes(role)) return false;
    const windowDays =
      ended.windowDays ?? DEFAULT_ARCHIVE_SUPERVISOR_WINDOW_DAYS;
    if (!(windowDays >= 0)) return false;
    return ended.now.getTime() < ended.endedAt.getTime() + windowDays * DAY_MS;
  }
  return false;
}

/**
 * Mirrors sg_can_send (352): ACTIVE only, and an owner/admin of the group's
 * account (listed or not), or on the open list with a staff label. `role` is
 * sg_resolve_role's answer: the account role for an owner/admin, else the
 * label. ENDED: nobody sends.
 */
export function canSend(
  role: GroupRole | null,
  status: GroupStatus,
  onList: boolean
): boolean {
  if (status !== 'ACTIVE' || role === null) return false;
  if (isArchiveRole(role)) return true;
  return onList && isStaffLabel(role);
}

/** Owner/admin: reads every group of the account and sends to every ACTIVE one (352). */
export function isArchiveRole(role: string): role is ArchiveRole {
  return (ARCHIVE_ROLES as readonly string[]).includes(role);
}

const cleanPart = (v: string | null | undefined): string =>
  (v ?? '').replace(/[*_~]/g, '').replace(/\s+/g, ' ').trim();

/**
 * The first message in a ready group (170). WhatsApp markup (`*bold*`,
 * `_italic_`): the inputs lose `*`, `_` and `~` and collapse whitespace so a
 * name cannot break the formatting. Without a product or a bank the second
 * paragraph falls back to a generic sentence.
 */
export function welcomeMessage(input: {
  customerName: string | null;
  product: string | null;
  bankName: string | null;
}): string {
  const name = cleanPart(input.customerName);
  const product = cleanPart(input.product);
  const bank = cleanPart(input.bankName);
  const hello = name ? `Hello ${name} 👋` : 'Hello 👋';
  const purpose =
    product && bank
      ? `This group is for your *${product}* application with *${bank}*.`
      : 'This group is for your application with Taamul Credit.';
  return [
    hello,
    `${purpose} Our *coordinators* are here with you: they'll post updates and ask for any documents the bank needs.`,
    'Ask us anything here at any time.\n_Taamul Credit team_',
  ].join('\n\n');
}

/** Every trunk-0 form of a phone, for comparing a sender with a number on file. */
export function forms(phone: string | null | undefined): string[] {
  const digits = normalizePhone(phone ?? '').replace(/^00/, '');
  return phoneVariants(digits);
}

/**
 * True when WhatsApp refused to add this phone. Refused entries are wa ids or
 * JIDs, and the phone is the raw contact row: `00…` is sent without the `00`,
 * so the two compare by form, never by exact digits.
 */
export function phoneWasRefused(
  refused: readonly string[],
  phone: string
): boolean {
  const wanted = new Set(forms(phone));
  return refused.some((r) =>
    forms(r.replace(/@[\s\S]*/, '')).some((f) => wanted.has(f))
  );
}

/** The invite code of a https://chat.whatsapp.com/<code> link, or null. */
export function inviteCodeOf(link: string | null): string | null {
  const m = link?.match(/^https:\/\/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)$/);
  return m ? m[1] : null;
}
