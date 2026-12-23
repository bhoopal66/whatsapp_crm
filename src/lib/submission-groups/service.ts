/**
 * Submission Group service (module 018a, migration 115): ties the store to the
 * WhatsApp Groups API (`whapi-groups-api.ts`) and the consent check.
 * A group is hosted by ONE company phone (`channelId`, frozen once WhatsApp has
 * the group); every automatic message goes out from it. A staff member's goes
 * out from their own linked number when that is in the group (deps.ownNumber),
 * as they wrote it; else from the hosting number, prefixed
 * `Name (Label): text`.
 * Which phone hosts it is settled when WhatsApp makes the group. While the
 * phones share new work (466) they make the groups one after another
 * (deps.createTurn, the product owner's rule of 2026-12-23), whichever number
 * the row was given; else the row's own number does, and a disconnected one
 * gives way to another (deps.standInNumber). The row moves under its create
 * claim (sg_move_create, 441), before the number is asked. After an unconfirmed
 * attempt it stays until that number's groups were looked through: WhatsApp may
 * have made the group already.
 *
 *   openForSubmission — DB group (idempotent per submission ref), then
 *     createGroup on the hosting number, then the WhatsApp group id is saved
 *     once. A failed createGroup leaves the group ACTIVE with no WhatsApp
 *     group id ("pending"); the next call (or `retryPending` from the cron)
 *     finishes it, so there is never a second group. Before the gateway is
 *     called the pending row is claimed (sg_claim_create, a lease judged by the
 *     DB clock or deps.now): only the claim holder calls createGroup
 *     (idempotency key = the group row id); anyone else returns the pending
 *     group. A failed createGroup releases the claim, recording the error. A
 *     WhatsApp group that cannot be saved (claim lost, DB error) is closed again
 *     only if the re-read row shows it cannot be live.
 *     An UNCONFIRMED attempt (timeout, 5xx, no id in the answer, or a claim that
 *     lapsed because its holder died) may have made a group nobody recorded, and
 *     no gateway has an idempotency key for it. It is counted in wa_create_error, the one
 *     column sg_release_create_claim can write, and every later attempt first
 *     lists the number's groups: the one that can only be ours is adopted, a
 *     complete list with no match allows a create, anything else does neither.
 *     After MAX_CREATE_ATTEMPTS only a person's retry (retryOne) tries again.
 *     Before every createGroup
 *     the claim holder re-checks consent (deps.consent: opt-out, do-not-contact,
 *     phone on record — never the caller's phone).
 *     Right before createGroup the holder takes a slot from the number's pace
 *     (457, pacing.ts), asking each number that may make the group in turn: with
 *     none the claim is released with the wait (an unconfirmed count kept in
 *     front of it), the group stays pending, and the cron claims nothing more for
 *     those numbers in its run. A slot goes back only when the gateway certainly
 *     refused, so nothing was made. A number that cannot make a group for a
 *     reason of its own (SubmissionGroupNumberUnableError) gives way to the next
 *     one at once, unless WhatsApp was asked: that is a failure like any other.
 *     Every create (first call, repeat call, cron, admin retry) ends here, so
 *     this is the one place a customer WhatsApp refused is sent the invite link
 *     1:1: best-effort, the outcome recorded by sg_note_invite, never failing
 *     the create. Consent was checked just before the createGroup.
 *   sendFromCrm — sg_send_begin writes the 'out' row as 'pending' (SQL decides
 *     who may send); then the consent check (refused: row 'blocked'), the send
 *     (error: row 'failed'; no answer from the sender's own number: left
 *     'pending' for its echo), and the row is settled
 *     'sent'. Nothing is sent without a stored row, and nothing goes out once the
 *     group is ENDED (sg_end waits for a begin in flight).
 *   endIfDue — shouldEnd → sg_end (ENDED at once) → closeGroup, but only once
 *     the group has no pending 'out' row; otherwise closeDeferred. A deferred or
 *     failed close is retried by the next call.
 *   A `waMode: 'none'` group (136) is the CRM record of a submission with no
 *   WhatsApp group: opened with no number and no consent check (nothing is
 *   sent to the customer), never created, claimed, invited or closed; a send
 *   is refused NO_WHATSAPP_GROUP before anything is stored; sg_end still ends
 *   it.
 *   sweepStalePending — pending 'out' rows older than olderThanMs → failed.
 *   viewArchive — sg_read_archive: the role is decided in SQL from the user id;
 *     audit row and read in one statement.
 */
import { isDefiniteSendRefusal } from '@/lib/whatsapp/provider';

import { noteCreatedMembership } from './membership';
import {
  assertWindowDays,
  DEFAULT_ARCHIVE_SUPERVISOR_WINDOW_DAYS,
  INVITE_RESEND_COOLDOWN_MS,
  inviteCodeOf,
  phoneWasRefused,
  prefixMessage,
  ROLE_LABELS,
  shouldEnd,
  welcomeMessage,
  type GroupRole,
  type StaffLabel,
} from './rules';
import {
  GROUP_PACE,
  groupPaceOf,
  waitingForPaceText,
  type GroupPace,
} from './pacing';
import type {
  AddNumberRefusal,
  ArchiveResult,
  ConsentAnswer,
  SubmissionGroup,
  SendStatus,
  SgOutMedia,
  SubmissionGroupStore,
  SystemKind,
  SystemSendRefusal,
  WaMode,
} from './store';
import {
  CREATE_STOPPED,
  createRefusedText,
  createWaits,
  NUMBER_DOWN_TEXT,
  numberDownWait,
  paceWaitUntil,
} from './wa-errors';

/** 210: what a staff member can attach; 'voice' is a recorded voice note. */
export type SgAttachmentKind = 'image' | 'video' | 'document' | 'voice';

export interface GroupMediaSend {
  kind: SgAttachmentKind;
  link: string;
  caption?: string;
  filename?: string;
  mimeType?: string;
}

/** Boundary to the WhatsApp Groups API (the adapter is in whapi-groups-api.ts). */
export interface GroupsApi {
  /**
   * `participants` are phone digits (customer first, then the optional
   * coordinator phone and the bank's coordinators' numbers). `idempotencyKey` is the submission group row id.
   */
  createGroup(
    channelId: string,
    participants: string[],
    subject: string,
    idempotencyKey: string
  ): Promise<{
    waGroupId: string;
    inviteLink: string | null;
    /** Participants WhatsApp refused to add; the group exists regardless. */
    refused?: string[];
  }>;
  /**
   * The number's own groups named exactly `subject` and created at or after
   * `since` (or at an unknown time). Throws unless the number's list was read
   * whole: an empty answer is taken to mean there is no such group.
   */
  findCreatedGroups(
    channelId: string,
    subject: string,
    since: Date
  ): Promise<FoundGroup[]>;
  sendGroupText(
    channelId: string,
    waGroupId: string,
    text: string,
    /** @mentioned numbers (digits), each written in `text` as `@<digits>`. */
    mentions?: readonly string[]
  ): Promise<{ waMessageId: string }>;
  /** 210: an attachment by public link; `caption` goes out as it is. */
  sendGroupMedia(
    channelId: string,
    waGroupId: string,
    media: GroupMediaSend
  ): Promise<{ waMessageId: string }>;
  /** `leaveAnyway`: our number leaves even if somebody could not be removed. */
  closeGroup(
    channelId: string,
    waGroupId: string,
    opts?: { leaveAnyway?: boolean }
  ): Promise<void>;
  /** Sends the group's invite link 1:1 to `to` from the hosting number. */
  sendInvite(channelId: string, inviteCode: string, to: string): Promise<void>;
  /** The group's current invite link, from the gateway. */
  getInviteLink(channelId: string, waGroupId: string): Promise<string>;
  /**
   * 211: add one number (digits) to the group. 'refused' is WhatsApp
   * declining (privacy settings, a number not on WhatsApp); a gateway
   * failure throws.
   */
  addParticipant(
    channelId: string,
    waGroupId: string,
    phone: string
  ): Promise<'added' | 'refused'>;
}

/** A WhatsApp group found on the hosting number by its name. */
export interface FoundGroup {
  waGroupId: string;
  /** Certainly made by our number, or our number is its superadmin. */
  owned: boolean;
  /** Not owned, and our number is not recognisable in it at all (unknown,
   *  or only under hidden ids): it may be ours. */
  ownerUnknown?: boolean;
  /** null = the gateway did not say. */
  createdAt: Date | null;
  /** Everyone but our number: phone digits, or the raw id of a hidden number (`…@lid`). */
  others: string[];
}

export type GroupStore = Pick<
  SubmissionGroupStore,
  | 'noteCustomerMembership'
  | 'adoptionRivals'
  | 'open'
  | 'get'
  | 'findByRef'
  | 'listPendingCreates'
  | 'openAccessLabel'
  | 'sendLabel'
  | 'claimCreate'
  | 'releaseCreateClaim'
  | 'attachWaGroup'
  | 'moveCreate'
  | 'numberLink'
  | 'takeCreateSlot'
  | 'voidCreateSlot'
  | 'beginSend'
  | 'beginMediaSend'
  | 'beginSystemSend'
  | 'settleSend'
  | 'sendState'
  | 'end'
  | 'markWaClosed'
  | 'noteInvite'
  | 'claimInvite'
  | 'recordWaCloseError'
  | 'countPendingOut'
  | 'closeHoldUntil'
  | 'failStalePending'
  | 'readArchive'
  | 'beginAddNumber'
  | 'settleAddNumber'
>;

/** Why a Resend invite was not attempted; the route words each one. */
export type ResendInviteRefusal =
  | 'not_active'
  | 'no_whatsapp'
  | 'no_group_yet'
  | 'detached'
  | 'opted_out'
  | 'do_not_contact'
  | 'no_phone'
  | 'already_joined'
  | 'too_soon';

export type ResendInviteResult =
  | { status: 'sent'; group: SubmissionGroup }
  | { status: 'refused'; code: ResendInviteRefusal }
  | { status: 'failed'; reason: string };

export type AddNumberResult =
  | { status: 'added' }
  /** WhatsApp would not add them: the link to share instead, when known. */
  | { status: 'refused'; inviteLink: string | null }
  | { status: 'not_allowed'; code: AddNumberRefusal }
  /** Certainly not added. */
  | { status: 'failed'; reason: string }
  /** WhatsApp gave no answer: the number may be in the group. */
  | { status: 'unconfirmed' };

/** Which numbers may make the next WhatsApp group. */
export interface CreateTurn {
  /** Those that may be asked now, the one whose turn it is first. */
  numbers: readonly string[];
  /** The pace (457) each of them keeps. */
  pace: GroupPace;
  /** When the first that still rests after its phone was linked may be asked; null: none rests. */
  restsUntil: Date | null;
}

export interface SubmissionGroupServiceDeps {
  store: GroupStore;
  api: GroupsApi;
  /** Opt-out / do-not-contact / phone of a contact (store.contactConsent). */
  consent: (contactId: string) => Promise<ConsentAnswer>;
  /** profiles.full_name of the user in the group's account (store.displayName). */
  displayName: (userId: string, accountId: string) => Promise<string | null>;
  /**
   * 219: a number now in the group; a staff member's saved number gets
   * them access (sg_staff_number_joined). Best-effort.
   */
  staffNumberJoined?: (groupId: string, phone: string) => Promise<unknown>;
  /** 170: the case's product and bank name for the welcome message. */
  welcomeDetails?: (
    groupId: string
  ) => Promise<{ product: string | null; bankName: string | null } | null>;
  /**
   * The sender's own WhatsApp number, when their message is to go out from it
   * (own-number.ts); null: from the hosting number.
   */
  ownNumber?: (
    group: SubmissionGroup,
    userId: string
  ) => Promise<string | null>;
  /**
   * While the phones share new work (466): the connected ones in turn, never
   * one in `failed`. Null: they do not, and a group is made on its own number.
   */
  createTurn?: (
    accountId: string,
    failed: ReadonlySet<string>
  ) => Promise<CreateTurn | null>;
  /**
   * Without turns: the connected number a waiting group whose own number is
   * disconnected can be made on, never one in `failed`; null: it stays where
   * it is.
   */
  standInNumber?: (
    group: SubmissionGroup,
    failed: ReadonlySet<string>
  ) => Promise<string | null>;
  /** Lease on a pending group's WhatsApp group creation (default 120000 ms). */
  createLeaseMs?: number;
  /** Clock for the create lease and the archive window; absent = the DB clock. */
  now?: () => Date;
  /** Days after the end the group's team_lead / coordinator may still read it. */
  archiveSupervisorWindowDays?: number;
  logger?: { warn(msg: string, meta?: Record<string, unknown>): void };
}

/**
 * The prefix text of each label: rules.ts's ROLE_LABELS, the one table the
 * "Sent as" preview reads too. 352: an unlisted owner/admin sends as
 * 'Manager'.
 */
export const STAFF_LABEL_TEXT: Record<GroupRole, string> = ROLE_LABELS;

export type GroupRefusal =
  | 'GROUP_NOT_FOUND'
  | 'GROUP_NOT_READY'
  /** 136: a submission recorded without a WhatsApp group; nothing can be sent. */
  | 'NO_WHATSAPP_GROUP'
  | 'NUMBER_REMOVED'
  | 'CONTACT_REMOVED'
  | 'SEND_NOT_ALLOWED'
  | 'UNKNOWN_USER';

/** WhatsApp's caption ceiling; the route caps the caption alone at this. */
const CAPTION_MAX = 1024;

/** The prefix can push a near-limit caption past WhatsApp's ceiling. */
export function fitCaption(prefixed: string): string {
  return prefixed.length <= CAPTION_MAX
    ? prefixed
    : `${prefixed.slice(0, CAPTION_MAX - 1)}…`;
}

/** sendFromCrm refused before anything was stored or sent. */
export class SubmissionGroupSendRefusedError extends Error {
  override readonly name = 'SubmissionGroupSendRefusedError';
  constructor(readonly reason: GroupRefusal) {
    super(`submission group send refused: ${reason}`);
  }
}

/**
 * A staff send broke before its row was stored (a read, or sg_send_begin
 * itself): WhatsApp was not asked. `message` is the cause's own.
 */
export class SubmissionGroupSendNotStoredError extends Error {
  override readonly name = 'SubmissionGroupSendNotStoredError';
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/**
 * The sender's own number refused the message, so nothing went out and the
 * hosting number was not asked. `message` is the cause's own.
 */
export class SubmissionGroupOwnNumberError extends Error {
  override readonly name = 'SubmissionGroupOwnNumberError';
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** The group's number is gone from the account (or never belonged to it). */
export class SubmissionGroupChannelError extends Error {
  override readonly name = 'SubmissionGroupChannelError';
  constructor(readonly channelId: string) {
    super(`WhatsApp number ${channelId} is not connected to this account`);
  }
}

/**
 * createGroup: this number certainly made no group, for a reason of its own (no phone linked, its gateway cannot create
 * one), so another can make it. `asked`: the request got as far as WhatsApp or its web page, so it counts in the number's
 * pace, in its turn, and as the workspace's last one (477). `message` is the cause's own.
 */
export class SubmissionGroupNumberUnableError extends Error {
  override readonly name = 'SubmissionGroupNumberUnableError';
  constructor(
    cause: unknown,
    readonly asked: boolean
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** How long a close keeps trying to take everyone out before our number leaves without them. */
export const CLOSE_GIVE_UP_MS = 24 * 60 * 60_000;

/** The group's number is marked disconnected: closeGroup called nothing, and the close waits for it. */
export class SubmissionGroupNumberDisconnectedError extends Error {
  override readonly name = 'SubmissionGroupNumberDisconnectedError';
  constructor(readonly channelId: string) {
    super(`WhatsApp number ${channelId} is disconnected`);
  }
}

/**
 * The number itself failed (network, timeout, gateway 5xx, revoked token, no phone linked), so its other groups would
 * fail the same way. A refusal about one group (403, 404, 409…), or a create nobody can settle, says nothing about the
 * number.
 */
export function isNumberFailure(err: unknown): boolean {
  if (err instanceof SubmissionGroupNumberUnableError) return true;
  const e = err as { status?: unknown; name?: unknown } | null;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return true;
  if (typeof e?.status !== 'number') return false;
  return e.status === 401 || e.status >= 500 || numberDownWait(errText(err));
}

/**
 * The cron's order of work: rows that have not failed before, then the ones that have, starting from another of
 * them each run. A number is skipped after one failure, so one group that always fails must not go first each time.
 */
export function failedLast<T>(
  rows: readonly T[],
  failed: (row: T) => boolean,
  nowMs: number
): T[] {
  const again = rows.filter(failed);
  const at = again.length ? Math.floor(nowMs / 120_000) % again.length : 0;
  return [
    ...rows.filter((r) => !failed(r)),
    ...again.slice(at),
    ...again.slice(0, at),
  ];
}

/** createGroup or sendGroupText failed before the gateway was called: no group, no message. */
export class SubmissionGroupNotAttemptedError extends Error {
  override readonly name = 'SubmissionGroupNotAttemptedError';
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** A retried create that neither adopted nor created: nobody can tell whether the group exists. */
export class SubmissionGroupCreateUnsettledError extends Error {
  override readonly name = 'SubmissionGroupCreateUnsettledError';
  constructor(
    reason: string,
    /** False: waiting or an unreadable list, which another try can settle. */
    readonly counts: boolean
  ) {
    super(reason);
  }
}

/** The consent check refused a send; the row was settled 'blocked'. */
export class SubmissionGroupSendBlockedError extends Error {
  override readonly name = 'SubmissionGroupSendBlockedError';
  constructor(readonly reason: 'opted_out' | 'do_not_contact') {
    super(`submission group send blocked: ${reason}`);
  }
}

/**
 * The gateway accepted the message but its row could not be settled 'sent'
 * (the settle threw, twice). WhatsApp holds the message: callers must not
 * invite a resend. The row stays pending until something settles it.
 */
export class SubmissionGroupSentNotRecordedError extends Error {
  override readonly name = 'SubmissionGroupSentNotRecordedError';
  constructor(
    readonly messageId: string,
    readonly waMessageId: string,
    cause: unknown
  ) {
    super(
      `submission group message ${messageId} (${waMessageId}) was sent but could not be recorded`,
      { cause }
    );
  }
}

/**
 * A send whose outcome nobody knows: the gateway timed out,
 * answered 5xx or lost its answer, so WhatsApp may hold the message. The
 * row is settled 'failed' (an echo can still correct it, inbound.ts).
 * `message` is the gateway error's own, which is the `cause`.
 */
export class SubmissionGroupSendUnconfirmedError extends Error {
  override readonly name = 'SubmissionGroupSendUnconfirmedError';
  constructor(
    readonly messageId: string,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/**
 * sendSystem stored the row but nothing was sent: the gateway refused, or a
 * read before it failed. The row is settled 'failed' and its key is used, so
 * another try takes a new key. `message` is the cause's own.
 */
export class SubmissionGroupSystemNotSentError extends Error {
  override readonly name = 'SubmissionGroupSystemNotSentError';
  constructor(
    readonly messageId: string,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export type OpenResult =
  | { consentRequired: true; group: null; inviteLink: null }
  | {
      consentRequired: false;
      created: boolean;
      group: SubmissionGroup;
      inviteLink: string | null;
      refusedParticipants: string[];
      /** This call sent the customer the invite link 1:1. */
      inviteSent: boolean;
    };

/** closeDeferred: ENDED, but closeGroup waits for a pending send, 170's close hold or a disconnected number; the next call retries. */
export type EndResult = {
  ended: boolean;
  reason: string | null;
  closed: boolean;
  closeError: string | null;
  closeDeferred: boolean;
  /** The close met the number failing (or disconnected), not the group: its other groups can wait. */
  numberDown?: true;
};

/**
 * sendSystem's outcome. `duplicate`: a row with this key already exists
 * (its own state in `sendStatus`); nothing new was stored or sent.
 * `refused`: sg_send_begin_system stored nothing, or (with `messageId`) the
 * group lost its number or contact right after and the row was settled
 * 'failed'; nothing was sent. `blocked`: the consent check refused and the
 * row was settled 'blocked'.
 */
export type SystemSendResult =
  | { status: 'sent'; messageId: string; waMessageId: string }
  | { status: 'duplicate'; messageId: string; sendStatus: SendStatus | null }
  | { status: 'refused'; code: SystemSendRefusal; messageId?: string }
  | { status: 'blocked'; reason: 'opted_out' | 'do_not_contact' };

type CreateOutcome =
  | { consentRequired: true }
  | {
      consentRequired: false;
      group: SubmissionGroup;
      inviteLink: string | null;
      refused: string[];
      inviteSent: boolean;
    };

export const DEFAULT_CREATE_LEASE_MS = 120_000;

/** One run looks at this many waiting groups: a number that rests (457) holds many, and they must not hide the others'. */
export const PENDING_CREATES_LIMIT = 500;

/** While its number has no slot, a group an unconfirmed attempt may have made is looked for in one of so many runs. */
const LOOK_EVERY_RUNS = 15;

/** Attempts with an unconfirmed outcome before only a person's retry may try again. */
export const MAX_CREATE_ATTEMPTS = 5;
/** No second create this soon after an unconfirmed one: WhatsApp may still be making the group. */
export const CREATE_QUIET_MS = 120_000;
/** Past this much of a claim no further number is asked for the group: as late as a lookup lets the first one be. */
export const ASK_ANOTHER_WITHIN_MS = 30_000;
/** How far WhatsApp's clock may disagree; a group this much older than its row is nobody's to judge. */
export const CREATE_CLOCK_SLACK_MS = 120_000;

/** What wa_create_error holds after an unconfirmed attempt: how many, and when the last one was. */
interface Unconfirmed {
  attempts: number;
  at: Date;
}
const UNCONFIRMED_RE =
  /^(?:Attempt (\d+) of \d+|Stopped after (\d+) attempts, the last) not confirmed at (\S+): /;

export function unconfirmedCreate(error: string | null): Unconfirmed | null {
  const m = error ? UNCONFIRMED_RE.exec(error) : null;
  if (!m) return null;
  return { attempts: Number(m[1] ?? m[2]), at: new Date(m[3]) };
}

export function unconfirmedError(u: Unconfirmed, why: string): string {
  const head =
    u.attempts >= MAX_CREATE_ATTEMPTS
      ? `${CREATE_STOPPED} after ${u.attempts} attempts, the last`
      : `Attempt ${u.attempts} of ${MAX_CREATE_ATTEMPTS}`;
  return `${head} not confirmed at ${u.at.toISOString()}: ${why}`;
}

/** A refusal the gateway gave (4xx) or a call never made; anything else may have made the group. */
function refusedCreate(err: unknown): boolean {
  if (
    err instanceof SubmissionGroupChannelError ||
    err instanceof SubmissionGroupNotAttemptedError
  )
    return true;
  const status = (err as { status?: unknown } | null)?.status;
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408
  );
}

/** While the phones take turns, a wait is one for all of them: it is kept under this, not under a number. */
const IN_TURN = 'in turn';

/** The turn of a number that alone may make the group. */
function ownTurn(
  channelId: string,
  pace: ReturnType<typeof groupPaceOf>
): CreateTurn {
  return 'restsUntil' in pace
    ? { numbers: [], pace: GROUP_PACE, restsUntil: pace.restsUntil }
    : { numbers: [channelId], pace, restsUntil: null };
}

// The invite's recorded failure (`invite_send_error`), one fixed category:
// every member of the group reads it in the dashboard, so the gateway's own
// error text (which can carry provider detail) stays in the server log.
const INVITE_NO_NUMBER = 'The hosting WhatsApp number is not available';
const INVITE_NO_LINK = 'The group has no invite link';
const INVITE_NOT_ALLOWED = 'The customer can no longer be contacted';
const INVITE_REFUSED = 'WhatsApp refused the invite';
const INVITE_NOT_SENT = 'The invite could not be sent';

/** A gateway error carries its HTTP `status`: the provider answered and refused. */
function inviteFailure(err: unknown): string {
  if (err instanceof SubmissionGroupChannelError) return INVITE_NO_NUMBER;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? INVITE_REFUSED : INVITE_NOT_SENT;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const CONSENT_REQUIRED = {
  consentRequired: true,
  group: null,
  inviteLink: null,
} as const;

export class SubmissionGroupService {
  constructor(private readonly deps: SubmissionGroupServiceDeps) {
    assertWindowDays(
      deps.archiveSupervisorWindowDays ?? DEFAULT_ARCHIVE_SUPERVISOR_WINDOW_DAYS
    );
  }

  private get log() {
    return this.deps.logger ?? console;
  }

  async openForSubmission(input: {
    accountId: string;
    submissionRef: string;
    contactId: string;
    /** NULL with `waMode: 'none'` (136): no hosting number. */
    channelId: string | null;
    /** 136: 'none' opens only the CRM record; default 'group'. Ignored for an existing group. */
    waMode?: WaMode;
    subject: string;
    coordinatorPhone: string | null;
    /** 142: the bank's coordinators' numbers (digits), added to the WhatsApp group too. */
    coordinatorPhones?: readonly string[];
    access: readonly { userId: string; label: StaffLabel }[];
    keyId: string | null;
    /** 141: stored on a new group as its customer name. Ignored for an existing group. */
    customerName: string | null;
  }): Promise<OpenResult> {
    const { store } = this.deps;
    // An existing group is returned as it stands (its number, mode and list never change here).
    let group = await store.findByRef(input.accountId, input.submissionRef);
    let created = false;
    if (!group) {
      // No row for a customer we may not message. A 'none' row messages nobody (136).
      if (
        input.waMode !== 'none' &&
        !(await this.deps.consent(input.contactId)).allowed
      )
        return CONSENT_REQUIRED;
      const r = await store.open(input);
      created = r.created;
      group = await store.get(r.groupId);
      if (!group) throw new Error(`submission group ${r.groupId} vanished`);
    }
    // Already complete, ENDED before its WhatsApp group existed, or never to have one (136): nothing to create.
    if (
      group.waMode === 'none' ||
      group.waGroupId !== null ||
      group.status !== 'ACTIVE'
    )
      return {
        consentRequired: false,
        created,
        group,
        inviteLink: group.inviteLink,
        refusedParticipants: [],
        inviteSent: false,
      };
    const out = await this.createPending(group);
    if (out.consentRequired) return CONSENT_REQUIRED;
    return {
      consentRequired: false,
      created,
      group: out.group,
      inviteLink: out.inviteLink,
      refusedParticipants: out.refused,
      inviteSent: out.inviteSent,
    };
  }

  /**
   * Cron: finishes ACTIVE groups still without a WhatsApp group and older than
   * `olderThanMs` through the same claim/create path. One group's failure is
   * reported, never thrown, so the rest still run. Nothing starts once `spent` says so; a number in
   * `failedChannels` is skipped, and one that fails is added (`isNumberFailure`), its other groups left for the
   * next run unless another number can make them. Once no slot of the pace (457) is left, on the group's number or on
   * all that take turns, nothing more is claimed for them in this run; such a number has not failed, so it is never
   * added to `failedChannels`.
   */
  async retryPending(input: {
    accountId: string;
    olderThanMs: number;
    spent?: () => boolean;
    failedChannels?: Set<string>;
  }): Promise<{
    attempted: number;
    created: string[];
    consentRequired: string[];
    failed: { groupId: string; error: string }[];
  }> {
    const now = this.deps.now?.() ?? new Date();
    // Only this account's rows: the adapter behind deps.api loads one account's numbers.
    const pending = await this.deps.store.listPendingCreates(
      new Date(now.getTime() - input.olderThanMs),
      { accountId: input.accountId, limit: PENDING_CREATES_LIMIT }
    );
    const result = {
      attempted: 0,
      created: [] as string[],
      consentRequired: [] as string[],
      failed: [] as { groupId: string; error: string }[],
    };
    const failedChannels = input.failedChannels ?? new Set<string>();
    const waiting = new Map<string, string | null>();
    const inTurn =
      pending.length > 0 &&
      (await this.turn(input.accountId, failedChannels)) !== null;
    // An attempt without an answer, or one that died, may have made its group. Their number can be without a slot for
    // days, so meanwhile they are looked for in turn, one a run.
    const unsure = new Set(
      pending.filter(
        (g) => unconfirmedCreate(g.waCreateError) || g.waCreateClaimedUntil
      )
    );
    const lookFor = [...unsure][
      Math.floor(now.getTime() / 120_000) %
        Math.max(unsure.size, LOOK_EVERY_RUNS)
    ];
    const asleep = (g: SubmissionGroup) =>
      unsure.has(g) && (paceWaitUntil(g.waCreateError) ?? now) > now;
    // A group waiting for its number (457) has not failed: it keeps its place in the queue.
    for (const g of failedLast(
      pending,
      (g) => !!g.waCreateError && !createWaits(g.waCreateError),
      now.getTime()
    )) {
      if (input.spent?.()) break;
      const key = inTurn ? IN_TURN : g.channelId;
      const why = key ? waiting.get(key) : undefined;
      if (g !== lookFor && (why !== undefined || asleep(g))) {
        // In turn or not, one that may have been made waits for its own number while that is disconnected.
        const own = inTurn && unsure.has(g) && numberDownWait(g.waCreateError);
        if (why && !own) await this.noteWait(g, why);
        continue;
      }
      // One a run while they take turns: groups that several numbers make in the same minute, with the same bank's
      // people in them, look like one sender to WhatsApp. A failed one may have been made too.
      const lookOnly =
        inTurn && result.created.length + result.failed.length > 0;
      if (lookOnly && g !== lookFor) continue;
      if (
        g.channelId &&
        failedChannels.has(g.channelId) &&
        (unsure.has(g) || (!inTurn && !(await this.standIn(g, failedChannels))))
      )
        continue;
      result.attempted++;
      try {
        const out = await this.createPending(g, {
          failedChannels,
          lookOnly,
          waiting,
        });
        if (out.consentRequired) result.consentRequired.push(g.id);
        else if (out.group.waGroupId !== null) result.created.push(g.id);
      } catch (err) {
        result.failed.push({ groupId: g.id, error: errText(err) });
      }
    }
    return result;
  }

  /**
   * Finishes one pending create now (the admin "retry" action) through the same claim/create path. A group that
   * already has its WhatsApp group, or has ENDED, is returned as it stands with no gateway call.
   */
  async retryOne(groupId: string): Promise<OpenResult> {
    const group = await this.deps.store.get(groupId);
    if (!group) throw new Error(`submission group ${groupId} not found`);
    if (
      group.waMode === 'none' ||
      group.waGroupId !== null ||
      group.status !== 'ACTIVE'
    )
      return {
        consentRequired: false,
        created: false,
        group,
        inviteLink: group.inviteLink,
        refusedParticipants: [],
        inviteSent: false,
      };
    const out = await this.createPending(group, { byPerson: true });
    if (out.consentRequired) return CONSENT_REQUIRED;
    return {
      consentRequired: false,
      created: false,
      group: out.group,
      inviteLink: out.inviteLink,
      refusedParticipants: out.refused,
      inviteSent: out.inviteSent,
    };
  }

  /**
   * The claim / consent re-check / create / attach path for one pending group. `byPerson`: an admin's retry, the
   * only caller that goes on once the attempts are used up (the lookup before the create still applies).
   * `failedChannels`: numbers not to call; the one that fails here is added. `lookOnly`: an earlier attempt's group
   * is looked for, and none is made. `waiting`: when no number has a slot
   * (457) for this create, the group's number (or `IN_TURN`) is added, with what the others that wait for it store
   * (null: nothing new).
   */
  private async createPending(
    group: SubmissionGroup,
    {
      byPerson = false,
      failedChannels = new Set<string>(),
      lookOnly = false,
      waiting,
    }: {
      byPerson?: boolean;
      failedChannels?: Set<string>;
      lookOnly?: boolean;
      waiting?: Map<string, string | null>;
    } = {}
  ): Promise<CreateOutcome> {
    const { store, api } = this.deps;
    // Number or contact deleted (115 detaches the group): nothing to create on, nobody to add.
    const { contactId } = group;
    let { channelId } = group;
    if (channelId === null || contactId === null)
      return {
        consentRequired: false,
        group,
        inviteLink: group.inviteLink,
        refused: [],
        inviteSent: false,
      };
    const asItStands = async (): Promise<CreateOutcome> => {
      const current = await store.get(group.id);
      return {
        consentRequired: false,
        group: current ?? group,
        inviteLink: current?.inviteLink ?? null,
        refused: [],
        inviteSent: false,
      };
    };
    const stopped = (u: Unconfirmed | null) =>
      !byPerson && u !== null && u.attempts >= MAX_CREATE_ATTEMPTS;
    const leaseMs = this.deps.createLeaseMs ?? DEFAULT_CREATE_LEASE_MS;
    let claimedAt = 0;
    const claim = () => {
      claimedAt = this.nowMs();
      return store.claimCreate(group.id, leaseMs, this.deps.now?.());
    };
    // Read before the claim: taking one over overwrites the lapsed lease that says its holder died while creating.
    const before = (await store.get(group.id)) ?? group;
    if (stopped(unconfirmedCreate(before.waCreateError))) return asItStands();
    // Only the holder of the create claim calls the gateway; anyone else gets the group as it stands.
    let token = await claim();
    if (token === null) return asItStands();
    let made: Awaited<ReturnType<GroupsApi['createGroup']>> | null = null;
    let customerPhone: string;
    let prior: Unconfirmed | null = null;
    let calling = false;
    let slot: string | null = null;
    try {
      // After the claim: nobody else writes the error now.
      const row = (await store.get(group.id)) ?? group;
      // Another attempt may have moved the group since it was read: looking on its old number would miss its WhatsApp
      // group and make a second one.
      channelId = row.channelId ?? channelId;
      group = { ...group, channelId };
      prior = unconfirmedCreate(row.waCreateError);
      if (before.waCreateClaimedUntil) {
        // Recorded at once, so an attempt that dies every time is still counted.
        prior = {
          attempts: (prior?.attempts ?? 0) + 1,
          at: new Date(before.waCreateClaimedUntil.getTime() - leaseMs),
        };
        await store.releaseCreateClaim(
          group.id,
          token,
          unconfirmedError(prior, 'the attempt was cut short')
        );
        if (stopped(prior)) return asItStands();
        token = await claim();
        if (token === null) return asItStands();
      }
      // Re-checked by the claim holder before every createGroup: a pending group's row says nothing about consent now.
      const consent = await this.deps.consent(contactId);
      if (!consent.allowed || !consent.phone) {
        // The reason is what the page shows and offers Retry for; an unconfirmed count stays in front of it.
        const why = createRefusedText(consent.reason);
        await this.releaseClaimQuietly(
          group.id,
          token,
          prior ? unconfirmedError(prior, why) : why
        );
        return { consentRequired: true };
      }
      // The customer, then the coordinator numbers. A 142 row's list is already deduped, capped and holds the
      // request's number; only an older row falls back to its single coordinator_phone. Compared as digits.
      customerPhone = consent.phone;
      const participants = [consent.phone];
      const seen = [consent.phone.replace(/\D/g, '')];
      const coordinators = group.coordinatorPhones?.length
        ? group.coordinatorPhones
        : [group.coordinatorPhone];
      for (const p of coordinators) {
        const d = (p ?? '').replace(/\D/g, '');
        if (d === '' || seen.includes(d)) continue;
        seen.push(d);
        participants.push(p!);
      }
      const turn = await this.turn(group.accountId, failedChannels);
      let by: CreateTurn;
      if (turn && !prior) by = turn;
      else {
        // The group's own number: it alone may make the group, or it may have made it at an earlier attempt.
        if (!prior) {
          const other = await this.standIn(group, failedChannels);
          if (other) {
            channelId = await this.moveCreate(
              group.id,
              token,
              channelId,
              other
            );
            group = { ...group, channelId };
          }
        }
        if (failedChannels.has(channelId)) {
          await this.releaseClaimQuietly(group.id, token, null);
          return asItStands();
        }
        // A disconnected number is not even asked: its stored status can lag a fresh link by minutes, and only when it
        // says connected is it known how long the number has to rest.
        let link: Awaited<ReturnType<GroupStore['numberLink']>>;
        try {
          link = await store.numberLink(group.accountId, channelId);
        } catch (err) {
          await this.paceUnread(group.id, token, prior, err);
          return asItStands();
        }
        if (link.down) {
          failedChannels.add(channelId);
          await this.leaveWaiting(
            group.id,
            token,
            prior,
            NUMBER_DOWN_TEXT,
            byPerson
          );
          return asItStands();
        }
        if (prior) {
          try {
            made = await this.findLost(group, channelId, participants);
          } catch (err) {
            // No number has a slot before then anyway: the group goes on waiting, and no attempt is used up.
            const until = paceWaitUntil(row.waCreateError);
            if (!until || until.getTime() <= this.nowMs()) throw err;
            if (isNumberFailure(err)) failedChannels.add(channelId);
            this.log.warn('an earlier attempt could not be settled', {
              groupId: group.id,
              err: errText(err),
            });
            await this.leaveWaiting(
              group.id,
              token,
              prior,
              waitingForPaceText(until),
              byPerson
            );
            return asItStands();
          }
        }
        // The earlier attempt made nothing there: any number may make the group now.
        by =
          turn ??
          ownTurn(channelId, groupPaceOf(link.since, new Date(this.nowMs())));
      }
      if (!made && lookOnly) {
        await this.releaseClaimQuietly(group.id, token, null);
        return asItStands();
      }
      if (!made) {
        // Not counted: nothing was tried. WhatsApp may still be making the last one.
        if (prior && this.nowMs() - prior.at.getTime() < CREATE_QUIET_MS)
          throw new SubmissionGroupCreateUnsettledError(
            'waiting before another attempt',
            false
          );
        // 457: every create waits for the pace of the number that makes it; no slot, no create. A number linked less
        // than a day ago rests: it has none.
        let nextAt = by.restsUntil;
        let unable: SubmissionGroupNumberUnableError | null = null;
        for (const id of by.numbers) {
          // The numbers share one claim: past it, another caller could make a second group beside a create still under way.
          if (unable && this.nowMs() - claimedAt > ASK_ANOTHER_WITHIN_MS)
            throw unable;
          let paced: Awaited<ReturnType<GroupStore['takeCreateSlot']>>;
          try {
            paced = await store.takeCreateSlot(group.accountId, id, by.pace);
          } catch (err) {
            await this.paceUnread(group.id, token, prior, err);
            return asItStands();
          }
          if (!paced.ok) {
            if (!nextAt || paced.nextAt < nextAt) nextAt = paced.nextAt;
            continue;
          }
          slot = paced.slot;
          // Before the number is asked: an attempt without an answer is looked for on the number the row names.
          if (id !== channelId) {
            channelId = await this.moveCreate(group.id, token, channelId, id);
            group = { ...group, channelId };
          }
          if (id !== channelId) {
            await this.voidSlotQuietly(group.id, slot);
            slot = null;
            continue;
          }
          calling = true;
          try {
            made = await api.createGroup(
              id,
              participants,
              group.subject,
              group.id
            );
            break;
          } catch (err) {
            if (!(err instanceof SubmissionGroupNumberUnableError)) throw err;
            unable = err;
            this.log.warn('a number could not make a group', {
              groupId: group.id,
              channelId: id,
              err: errText(err),
            });
            failedChannels.add(id);
            if (!err.asked) await this.voidSlotQuietly(group.id, slot);
            slot = null;
            calling = false;
            // No number has a slot this soon after one that is used (477). Not a wait: a group WhatsApp refuses on every
            // number would keep its place, and hold up those behind it for good.
            if (err.asked) throw err;
          }
        }
        if (!made) {
          if (unable && !nextAt) throw unable;
          const why = nextAt
            ? waitingForPaceText(nextAt)
            : // Those that failed in this run may be connected.
              failedChannels.size > 0
              ? null
              : NUMBER_DOWN_TEXT;
          waiting?.set(turn ? IN_TURN : channelId, why);
          if (why)
            await this.leaveWaiting(group.id, token, prior, why, byPerson);
          else await this.releaseClaimQuietly(group.id, token, null);
          return asItStands();
        }
      }
    } catch (err) {
      if (isNumberFailure(err)) failedChannels.add(channelId);
      const unconfirmed = calling && !refusedCreate(err);
      // Certainly refused, so nothing was made: the slot goes back.
      if (calling && !unconfirmed && slot !== null)
        await this.voidSlotQuietly(group.id, slot);
      const counts =
        calling ||
        (err instanceof SubmissionGroupCreateUnsettledError && err.counts);
      // Once one attempt is unconfirmed the row stays so, whatever the later ones answered.
      const next: Unconfirmed | null =
        prior || unconfirmed
          ? {
              attempts: (prior?.attempts ?? 0) + (counts ? 1 : 0),
              at: unconfirmed || !prior ? new Date(this.nowMs()) : prior.at,
            }
          : null;
      const text = errText(err);
      if (token !== null)
        await this.releaseClaimQuietly(
          group.id,
          token,
          next ? unconfirmedError(next, text) : text
        );
      throw err;
    }
    let attached: boolean;
    try {
      attached = await store.attachWaGroup(
        group.id,
        made.waGroupId,
        made.inviteLink,
        token
      );
    } catch (err) {
      await this.discardIfOrphan(group, made.waGroupId, err);
      throw err;
    }
    if (!attached) {
      // Our claim expired and another caller took it (or the group ended).
      const current = await this.discardIfOrphan(
        group,
        made.waGroupId,
        'create claim lost'
      );
      return {
        consentRequired: false,
        group: current ?? group,
        inviteLink: current?.inviteLink ?? null,
        refused: [],
        inviteSent: false,
      };
    }
    const live: SubmissionGroup = {
      ...group,
      waGroupId: made.waGroupId,
      inviteLink: made.inviteLink,
      waCreateError: null,
    };
    const refused = made.refused ?? [];
    const invite = phoneWasRefused(refused, customerPhone)
      ? await this.inviteCustomer(live, channelId, customerPhone)
      : { group: live, sent: false };
    await noteCreatedMembership(store, group.id, customerPhone, refused);
    return {
      consentRequired: false,
      group: invite.group,
      inviteLink: made.inviteLink,
      refused,
      inviteSent: invite.sent,
    };
  }

  /** deps.createTurn; a failed read leaves every group to the number it was given. */
  private async turn(
    accountId: string,
    failed: ReadonlySet<string>
  ): Promise<CreateTurn | null> {
    try {
      return (await this.deps.createTurn?.(accountId, failed)) ?? null;
    } catch (err) {
      this.log.warn('whose turn it is to make a group could not be read', {
        accountId,
        err: errText(err),
      });
      return null;
    }
  }

  /** deps.standInNumber; a failed read leaves the group where it is. */
  private async standIn(
    group: SubmissionGroup,
    failed: ReadonlySet<string>
  ): Promise<string | null> {
    try {
      return (await this.deps.standInNumber?.(group, failed)) ?? null;
    } catch (err) {
      this.log.warn('another number could not be looked up', {
        groupId: group.id,
        err: errText(err),
      });
      return null;
    }
  }

  /** Moves a claimed waiting group to `to`; answers the number it is on afterwards. */
  private async moveCreate(
    groupId: string,
    token: string,
    from: string,
    to: string
  ): Promise<string> {
    const { store } = this.deps;
    try {
      return (await store.moveCreate(groupId, token, to)) ? to : from;
    } catch (err) {
      this.log.warn('waiting group could not be moved to another number', {
        groupId,
        err: errText(err),
      });
      // Without migration 441 it is where it was; a lost answer may hide a move that was made, and the WhatsApp
      // group must be made on the number the row names.
      return (await store.get(groupId))?.channelId ?? from;
    }
  }

  private nowMs(): number {
    return (this.deps.now?.() ?? new Date()).getTime();
  }

  /**
   * The WhatsApp group an earlier unconfirmed attempt made, or null when the number certainly has none. Adopts only
   * the one group that can be nobody else's: this exact subject, created after the row (so after its first attempt),
   * held by no submission, no other submission of the same name still without its group, and nobody in it we did
   * not ask for. Anything less throws, and the caller neither adopts nor creates.
   */
  private async findLost(
    group: SubmissionGroup,
    channelId: string,
    participants: readonly string[]
  ): Promise<Awaited<ReturnType<GroupsApi['createGroup']>> | null> {
    const { store, api } = this.deps;
    const unsettled = (why: string) =>
      new SubmissionGroupCreateUnsettledError(why, true);
    // WhatsApp keeps whole seconds.
    const first = Math.floor(group.createdAt.getTime() / 1000) * 1000;
    const found = await api.findCreatedGroups(
      channelId,
      group.subject,
      new Date(first - CREATE_CLOCK_SLACK_MS)
    );
    if (found.length === 0) return null;
    // Read after the list: a submission whose group is in it already has its row.
    const rivals = await store.adoptionRivals(
      group,
      found.map((f) => f.waGroupId)
    );
    // A group our number did not make is never ours, and no reason to wait:
    // a stranger's same-named group must not block our own create.
    const free = found.filter(
      (f) => f.owned && !rivals.held.includes(f.waGroupId)
    );
    // One whose maker cannot be told may be our own earlier group: wait,
    // rather than put the customer in a second one.
    if (
      found.some(
        (f) => !f.owned && f.ownerUnknown && !rivals.held.includes(f.waGroupId)
      )
    )
      throw unsettled(
        'a WhatsApp group has this name, but whether our number made it cannot be read'
      );
    if (free.length === 0) return null;
    if (free.length > 1)
      throw unsettled('several WhatsApp groups have this name');
    if (rivals.twin)
      throw unsettled(
        'a WhatsApp group has this name, and another submission of the same name is waiting for its own'
      );
    const [it] = free;
    if (it.createdAt === null || it.createdAt.getTime() < first)
      throw unsettled(
        'a WhatsApp group has this name, but not certainly from this submission'
      );
    if (
      it.others.some(
        (o) =>
          !o.includes('@') && !participants.some((p) => phoneWasRefused([o], p))
      )
    )
      throw unsettled(
        'a WhatsApp group has this name, but other people are in it'
      );
    let inviteLink: string | null = null;
    try {
      inviteLink = await api.getInviteLink(channelId, it.waGroupId);
    } catch {
      // Best-effort, as on a create.
    }
    this.log.warn('WhatsApp group of an unconfirmed create adopted', {
      groupId: group.id,
      waGroupId: it.waGroupId,
    });
    // Behind a hidden id may be anyone we asked for: nobody is then called missing.
    const refused = it.others.some((o) => o.includes('@'))
      ? []
      : participants.filter((p) => !phoneWasRefused(it.others, p));
    return { waGroupId: it.waGroupId, inviteLink, refused };
  }

  /** Sends a refused customer the group's invite link and records the outcome. Never throws. */
  private async inviteCustomer(
    group: SubmissionGroup,
    channelId: string,
    phone: string
  ): Promise<{ group: SubmissionGroup; sent: boolean }> {
    const code = inviteCodeOf(group.inviteLink);
    let sent = false;
    let error: string | null = INVITE_NO_LINK;
    if (code) {
      try {
        // Consent was judged before createGroup; the customer may have opted out since.
        let allowed = false;
        let refusal = INVITE_NOT_ALLOWED;
        try {
          if (group.contactId)
            allowed = (await this.deps.consent(group.contactId)).allowed;
        } catch (err) {
          // A failed read is not a customer who opted out: say so to staff.
          refusal = INVITE_NOT_SENT;
          this.log.warn('invite consent could not be re-read', {
            groupId: group.id,
            err: errText(err),
          });
        }
        if (!allowed) {
          error = refusal;
          return {
            group: await this.recordInvite(group, false, error),
            sent: false,
          };
        }
        await this.deps.api.sendInvite(channelId, code, phone);
        sent = true;
        error = null;
      } catch (err) {
        this.log.warn('invite link could not be sent', {
          groupId: group.id,
          err: errText(err),
        });
        error = inviteFailure(err);
      }
    }
    return { group: await this.recordInvite(group, sent, error), sent };
  }

  /**
   * A person's Resend invite. Unlike `inviteCustomer` the outcome is answered, not only recorded, and a group with
   * no usable stored link fetches one for this send (it is not stored). A refusal records nothing. The cooldown is
   * spent atomically by `claimInvite` just before the gateway, so simultaneous requests send once and a failed
   * attempt (which may have reached the customer) waits too.
   */
  async resendInvite(groupId: string): Promise<ResendInviteResult> {
    const refused = (code: ResendInviteRefusal): ResendInviteResult => ({
      status: 'refused',
      code,
    });
    const group = await this.deps.store.get(groupId);
    if (!group || group.status !== 'ACTIVE') return refused('not_active');
    if (group.waMode === 'none') return refused('no_whatsapp');
    const { channelId, contactId, waGroupId } = group;
    if (!waGroupId) return refused('no_group_yet');
    if (!channelId || !contactId) return refused('detached');

    if (group.customerMembership === 'joined') return refused('already_joined');

    const consent = await this.deps.consent(contactId);
    if (!consent.allowed || !consent.phone)
      return refused(consent.reason ?? 'no_phone');

    if (
      !(await this.deps.store.claimInvite(
        group.id,
        INVITE_RESEND_COOLDOWN_MS / 1000
      ))
    )
      return refused('too_soon');

    let error: string | null = null;
    try {
      const code =
        inviteCodeOf(group.inviteLink) ??
        inviteCodeOf(await this.deps.api.getInviteLink(channelId, waGroupId));
      if (code) await this.deps.api.sendInvite(channelId, code, consent.phone);
      else error = INVITE_NO_LINK;
    } catch (err) {
      this.log.warn('invite link could not be resent', {
        groupId: group.id,
        err: errText(err),
      });
      error = inviteFailure(err);
    }
    const recorded = await this.recordInvite(group, error === null, error);
    return error === null
      ? { status: 'sent', group: recorded }
      : { status: 'failed', reason: error };
  }

  /**
   * 211: a person adds another phone number to the group. SQL decides
   * (access, state, consent, limit) and logs the attempt as pending; the
   * gateway adds; the outcome is settled once. A refusal by WhatsApp
   * answers the invite link for the person to share themselves: nothing
   * is sent 1:1 to a number the customer never wrote from.
   */
  async addNumber(
    groupId: string,
    userId: string,
    phone: string
  ): Promise<AddNumberResult> {
    const begun = await this.deps.store.beginAddNumber(groupId, userId, phone);
    if (!begun.ok) return { status: 'not_allowed', code: begun.code };
    const settle = async (
      status: 'added' | 'refused' | 'failed',
      error: string | null
    ) => {
      try {
        await this.deps.store.settleAddNumber(begun.id, status, error);
      } catch (err) {
        this.log.warn('add number outcome could not be recorded', {
          groupId,
          err: errText(err),
        });
      }
    };
    let outcome: 'added' | 'refused';
    try {
      outcome = await this.deps.api.addParticipant(
        begun.channelId,
        begun.waGroupId,
        phone
      );
    } catch (err) {
      this.log.warn('number could not be added to the group', {
        groupId,
        err: errText(err),
      });
      await settle('failed', errText(err));
      if (err instanceof SubmissionGroupChannelError)
        return { status: 'failed', reason: INVITE_NO_NUMBER };
      if (
        err instanceof SubmissionGroupNotAttemptedError ||
        isDefiniteSendRefusal(err)
      )
        return {
          status: 'failed',
          reason: 'The number could not be added; try again',
        };
      return { status: 'unconfirmed' };
    }
    await settle(outcome, null);
    if (outcome === 'added') {
      try {
        await this.deps.staffNumberJoined?.(groupId, phone);
      } catch (err) {
        this.log.warn('staff number access could not be granted', {
          groupId,
          err: errText(err),
        });
      }
      return { status: 'added' };
    }
    let link = begun.inviteLink;
    if (!link) {
      try {
        link = await this.deps.api.getInviteLink(
          begun.channelId,
          begun.waGroupId
        );
      } catch {
        link = null;
      }
    }
    return { status: 'refused', inviteLink: link };
  }

  /** The group as it stands after the record; a failed record is logged, since the send already happened (or not). */
  private async recordInvite(
    group: SubmissionGroup,
    sent: boolean,
    error: string | null
  ): Promise<SubmissionGroup> {
    try {
      if (await this.deps.store.noteInvite(group.id, sent, error))
        return (await this.deps.store.get(group.id)) ?? group;
    } catch (err) {
      this.log.warn('invite outcome could not be recorded', {
        groupId: group.id,
        sent,
        err: errText(err),
      });
    }
    return group;
  }

  /**
   * After a failed attach: `waGroupId` is live only when the re-read row stores exactly this id (an attach that
   * threw after committing). A row holding another group, ENDED or gone means ours is an orphan and is closed. On a
   * row still pending it stays open: the next attempt, or the one that took our claim, finds it by name and adopts
   * it (closing it would break a group being adopted, or cost the customer a second one). A failed re-read keeps it
   * open too, since it may be live.
   */
  private async discardIfOrphan(
    group: SubmissionGroup,
    waGroupId: string,
    why: unknown
  ): Promise<SubmissionGroup | null> {
    let current: SubmissionGroup | null;
    try {
      current = await this.deps.store.get(group.id);
    } catch (err) {
      this.log.warn('WhatsApp group kept open: group could not be re-read', {
        groupId: group.id,
        waGroupId,
        why: errText(why),
        err: errText(err),
      });
      return null;
    }
    const live = current !== null && current.waGroupId === waGroupId;
    const adoptable =
      current !== null &&
      current.status === 'ACTIVE' &&
      current.waGroupId === null;
    if (adoptable)
      this.log.warn('WhatsApp group kept open: its row is still pending', {
        groupId: group.id,
        waGroupId,
        why: errText(why),
      });
    if (!live && !adoptable && group.channelId !== null) {
      try {
        await this.deps.api.closeGroup(group.channelId, waGroupId, {
          leaveAnyway: true,
        });
      } catch (err) {
        this.log.warn('orphan WhatsApp group could not be closed', {
          groupId: group.id,
          waGroupId,
          why: errText(why),
          err: errText(err),
        });
      }
    }
    return current;
  }

  /**
   * Leaves a claimed group waiting for its number (457): `why` is what its row stores. A wait is not an attempt, and
   * an unconfirmed count stays in front of it. A person's retry of a stopped group (its attempts used up) counts as
   * one more attempt, left to the cron, which takes a number's slot within a minute of it opening (a person pressing
   * again would rarely find one free). So that group goes back to one attempt short of the limit.
   */
  private async leaveWaiting(
    groupId: string,
    token: string,
    prior: Unconfirmed | null,
    why: string,
    byPerson: boolean
  ): Promise<void> {
    const attempts = Math.min(
      prior?.attempts ?? 0,
      byPerson ? MAX_CREATE_ATTEMPTS - 1 : Infinity
    );
    await this.releaseClaimQuietly(
      groupId,
      token,
      prior ? unconfirmedError({ ...prior, attempts }, why) : why
    );
  }

  /** Whether the number may make a group could not be read: the claimed group is left as it was, to be tried again. */
  private async paceUnread(
    groupId: string,
    token: string,
    prior: Unconfirmed | null,
    err: unknown
  ): Promise<void> {
    this.log.warn('group creation pace could not be read', {
      groupId,
      err: errText(err),
    });
    const why = "this number's pace could not be read";
    await this.releaseClaimQuietly(
      groupId,
      token,
      prior ? unconfirmedError(prior, why) : why
    );
  }

  /**
   * A group skipped with its number may still say that the number is disconnected, though it is linked again, or name a
   * time that has passed, or a later one than that of the number whose turn it is: it takes over until when it waits.
   * Any other reason stays. A lapsed lease is left alone: it says that its holder died while creating.
   */
  private async noteWait(group: SubmissionGroup, why: string): Promise<void> {
    const until = paceWaitUntil(why);
    const outdated = (error: string | null) => {
      const said = paceWaitUntil(error);
      return (
        numberDownWait(error) ||
        (said !== null &&
          (said.getTime() < this.nowMs() || (until !== null && said > until)))
      );
    };
    if (!outdated(group.waCreateError) || group.waCreateClaimedUntil) return;
    const { store } = this.deps;
    try {
      const token = await store.claimCreate(
        group.id,
        this.deps.createLeaseMs ?? DEFAULT_CREATE_LEASE_MS,
        this.deps.now?.()
      );
      if (token === null) return;
      // Read again under the claim: an attempt may have ended since the list was read, and its count must not be lost.
      const row = await store.get(group.id).catch(() => null);
      const error = row?.waCreateError ?? null;
      if (outdated(error))
        await this.leaveWaiting(
          group.id,
          token,
          unconfirmedCreate(error),
          why,
          false
        );
      else await this.releaseClaimQuietly(group.id, token, null);
    } catch (err) {
      this.log.warn('a wait could not be noted', {
        groupId: group.id,
        err: errText(err),
      });
    }
  }

  private async voidSlotQuietly(groupId: string, slot: string): Promise<void> {
    try {
      await this.deps.store.voidCreateSlot(slot);
    } catch (err) {
      // The slot stays spent: the number waits a little longer than it had to.
      this.log.warn('group creation slot could not be given back', {
        groupId,
        err: errText(err),
      });
    }
  }

  private async releaseClaimQuietly(
    groupId: string,
    token: string,
    error: string | null
  ): Promise<void> {
    try {
      await this.deps.store.releaseCreateClaim(groupId, token, error);
    } catch (err) {
      // The lease expires on its own; until then a retry returns the pending group.
      this.log.warn('create claim could not be released', {
        groupId,
        err: errText(err),
      });
    }
  }

  /** Sends `text` into the group: as it is from the sender's own number, else prefixed with their name and label. */
  async sendFromCrm(input: {
    groupId: string;
    userId: string;
    text: string;
    /** Already checked against `text` (normalizeMentions); the prefix holds none. */
    mentions?: readonly string[];
    /** The CRM wrote it in this person's name: from the hosting number, as all it writes. */
    automatic?: boolean;
  }): Promise<{
    messageId: string;
    prefixedBody: string;
    waMessageId: string;
  }> {
    const { store, api } = this.deps;
    return this.sendAsStaff(
      input.groupId,
      input.userId,
      (from) =>
        from ? prefixMessage(from.name, from.label, input.text) : input.text,
      (groupId, prefixed) =>
        store.beginSend(groupId, input.userId, input.text, prefixed),
      (channelId, waGroupId, prefixed) =>
        input.mentions && input.mentions.length > 0
          ? api.sendGroupText(channelId, waGroupId, prefixed, input.mentions)
          : api.sendGroupText(channelId, waGroupId, prefixed),
      input.automatic
    );
  }

  /**
   * 210: an attachment (already uploaded to chat-media; `link` is its public
   * URL) into the group. From the hosting number the caption is prefixed like
   * a text; with no caption the attachment carries just `Name (Label)`.
   * Stored as type 'audio' for a voice note, sent as 'voice'.
   */
  async sendMediaFromCrm(input: {
    groupId: string;
    userId: string;
    kind: SgAttachmentKind;
    link: string;
    /** The chat-media object path of `link`, kept on the row. */
    path: string;
    caption?: string;
    filename?: string;
    mimeType?: string;
  }): Promise<{
    messageId: string;
    prefixedBody: string;
    waMessageId: string;
  }> {
    const { store, api } = this.deps;
    const caption = input.caption ?? '';
    const media: SgOutMedia = {
      link: input.link,
      mime_type: input.mimeType ?? null,
      filename: input.filename ?? null,
      path: input.path,
    };
    return this.sendAsStaff(
      input.groupId,
      input.userId,
      (from) =>
        from
          ? fitCaption(
              caption === ''
                ? prefixMessage(from.name, from.label, '').replace(/: $/, '')
                : prefixMessage(from.name, from.label, caption)
            )
          : caption,
      (groupId, prefixed) =>
        store.beginMediaSend(
          groupId,
          input.userId,
          input.kind === 'voice' ? 'audio' : input.kind,
          caption,
          prefixed,
          media
        ),
      (channelId, waGroupId, prefixed) =>
        api.sendGroupMedia(channelId, waGroupId, {
          kind: input.kind,
          link: input.link,
          caption: prefixed || undefined,
          filename: input.filename,
          mimeType: input.mimeType,
        })
    );
  }

  /**
   * The one staff send path: refusals before anything is stored, the row
   * pending (`begin`), consent (blocked), the gateway (`send`; failed, or left
   * pending when the sender's own number gave no answer), then settled sent.
   * `compose` builds the text that goes out: `from` is the name and label to
   * put in front, null on the sender's own number.
   */
  private async sendAsStaff(
    groupId: string,
    userId: string,
    compose: (from: { name: string; label: string } | null) => string,
    begin: (groupId: string, prefixed: string) => Promise<string | null>,
    send: (
      channelId: string,
      waGroupId: string,
      prefixed: string
    ) => Promise<{ waMessageId: string }>,
    automatic = false
  ): Promise<{
    messageId: string;
    prefixedBody: string;
    waMessageId: string;
  }> {
    const input = { groupId, userId };
    const { store } = this.deps;
    // Until the row is stored nothing went out, whatever breaks.
    const unstored = (err: unknown): never => {
      throw new SubmissionGroupSendNotStoredError(err);
    };
    const group = await store.get(input.groupId).catch(unstored);
    if (!group) throw new SubmissionGroupSendRefusedError('GROUP_NOT_FOUND');
    if (group.waMode === 'none')
      throw new SubmissionGroupSendRefusedError('NO_WHATSAPP_GROUP');
    if (group.waGroupId === null)
      throw new SubmissionGroupSendRefusedError('GROUP_NOT_READY');
    // 115 detaches a group whose number or contact was deleted: no gateway to
    // send through, and no customer the CRM still keeps.
    if (group.channelId === null)
      throw new SubmissionGroupSendRefusedError('NUMBER_REMOVED');
    if (group.contactId === null)
      throw new SubmissionGroupSendRefusedError('CONTACT_REMOVED');
    const { channelId, contactId, waGroupId } = group;
    const name = await this.deps
      .displayName(input.userId, group.accountId)
      .catch(unstored);
    if (!name) throw new SubmissionGroupSendRefusedError('UNKNOWN_USER');
    // The prefix label is the open access row's label, else (352) an
    // unlisted owner/admin's role; sg_send_begin re-decides under the group lock.
    const label = await store.sendLabel(group.id, input.userId).catch(unstored);
    if (!label) throw new SubmissionGroupSendRefusedError('SEND_NOT_ALLOWED');
    // Decided before the row is written: it holds the text as it goes out.
    const own = automatic ? null : await this.ownNumberOf(group, input.userId);
    const prefixed = compose(
      own ? null : { name, label: STAFF_LABEL_TEXT[label] }
    );

    // The row exists (pending) before anything goes to the gateway.
    const messageId = await begin(group.id, prefixed).catch(unstored);
    if (messageId === null)
      throw new SubmissionGroupSendRefusedError('SEND_NOT_ALLOWED');

    let consent: ConsentAnswer;
    try {
      consent = await this.deps.consent(contactId);
    } catch (err) {
      await this.settleQuietly(messageId, 'failed');
      throw err;
    }
    if (!consent.allowed && consent.reason) {
      await this.settleQuietly(messageId, 'blocked');
      throw new SubmissionGroupSendBlockedError(consent.reason);
    }
    // A missing phone does not block a group send: the customer is already in the group.

    let sent: { waMessageId: string };
    try {
      sent = await send(own ?? channelId, waGroupId, prefixed);
    } catch (err) {
      // A refusal (the number is gone, a gateway 4xx) sent nothing; anything
      // else may have gone out.
      const refused =
        isDefiniteSendRefusal(err) ||
        err instanceof SubmissionGroupChannelError;
      if (own !== null && refused) {
        // Said even if the row reads 'sent' by now: that is the echo of the
        // same words typed on the phone, not of this send.
        await this.settleQuietly(messageId, 'failed');
        throw new SubmissionGroupOwnNumberError(err);
      }
      // The gateway may have sent it and lost only the answer: if the
      // echo (inbound.ts) already settled the row 'sent', telling the user
      // it failed would invite a duplicate resend.
      const echoed = await this.echoedSent(messageId);
      if (echoed !== null)
        throw new SubmissionGroupSentNotRecordedError(messageId, echoed, err);
      // Left pending: the own number's echo settles nothing else
      // (settleOwnNumberEcho), and without one the cron fails it.
      if (own !== null)
        throw new SubmissionGroupSendUnconfirmedError(messageId, err);
      // The echo can still land between that read and this settle: then
      // the row is no longer pending, and a second read finds it sent.
      if (!(await this.settleQuietly(messageId, 'failed'))) {
        const late = await this.echoedSent(messageId);
        if (late !== null)
          throw new SubmissionGroupSentNotRecordedError(messageId, late, err);
      }
      if (refused) throw err;
      throw new SubmissionGroupSendUnconfirmedError(messageId, err);
    }
    // Not pending any more (swept, or settled elsewhere) but WhatsApp has
    // it: report it as sent-not-recorded, never as a failure to resend.
    if (!(await this.settleSent(messageId, sent.waMessageId))) {
      throw new SubmissionGroupSentNotRecordedError(
        messageId,
        sent.waMessageId,
        new Error(`message ${messageId} is no longer pending`)
      );
    }
    return { messageId, prefixedBody: prefixed, waMessageId: sent.waMessageId };
  }

  /** The sender's own number for this message, or null. A failed lookup never stops a send. */
  private async ownNumberOf(
    group: SubmissionGroup,
    userId: string
  ): Promise<string | null> {
    try {
      return (await this.deps.ownNumber?.(group, userId)) ?? null;
    } catch (err) {
      this.log.warn("the sender's own number could not be looked up", {
        groupId: group.id,
        err: errText(err),
      });
      return null;
    }
  }

  /**
   * 170: the welcome message, once, when the WhatsApp group is ready. The key
   * makes a repeat a no-op. Never throws: a failed welcome must not fail the
   * request or the cron pass that created the group.
   */
  async sendWelcomeIfDue(groupId: string): Promise<SystemSendResult | null> {
    try {
      const group = await this.deps.store.get(groupId);
      if (
        !group ||
        group.waMode !== 'group' ||
        group.waGroupId === null ||
        group.status !== 'ACTIVE'
      )
        return null;
      const details = (await this.deps.welcomeDetails?.(groupId)) ?? null;
      return await this.sendSystem({
        groupId,
        kind: 'welcome',
        key: 'welcome',
        text: welcomeMessage({
          customerName: group.customerName ?? null,
          product: details?.product ?? null,
          bankName: details?.bankName ?? null,
        }),
      });
    } catch (err) {
      this.log.warn('welcome message not sent', { groupId, err });
      return null;
    }
  }

  /**
   * Sends an automatic message (170: welcome, status update) into the group
   * from its hosting number, with no name prefix. Same safety as
   * sendFromCrm: the row exists before the gateway, consent is re-checked,
   * and a failure settles the row 'failed'. Nothing sent (a refusal, a failed
   * read): SubmissionGroupSystemNotSentError. An outcome nobody knows:
   * SubmissionGroupSendUnconfirmedError, unless the gateway's echo shows it went
   * out (SubmissionGroupSentNotRecordedError).
   * `key` makes it at most once per group: a repeat answers `duplicate`.
   * `beforeGateway` runs last before the gateway; if it throws, nothing is
   * sent.
   */
  async sendSystem(input: {
    groupId: string;
    kind: SystemKind;
    key: string;
    text: string;
    beforeGateway?: (messageId: string) => Promise<void>;
  }): Promise<SystemSendResult> {
    const { store, api } = this.deps;
    const begun = await store.beginSystemSend(
      input.groupId,
      input.kind,
      input.key,
      input.text
    );
    if ('refused' in begun) {
      return begun.refused === 'DUPLICATE'
        ? {
            status: 'duplicate',
            messageId: begun.id,
            sendStatus: begun.sendStatus,
          }
        : { status: 'refused', code: begun.refused };
    }
    const messageId = begun.id;
    const notSent = async (err: unknown) => {
      await this.settleQuietly(messageId, 'failed');
      return new SubmissionGroupSystemNotSentError(messageId, err);
    };

    // sg_send_begin_system checked the number, group and contact under the
    // group lock; they are frozen or only ever cleared, so a re-read that
    // finds one gone means it went in between and nothing may be sent.
    let group: SubmissionGroup | null;
    try {
      group = await store.get(input.groupId);
    } catch (err) {
      throw await notSent(err);
    }
    if (!group?.channelId || !group.waGroupId || !group.contactId) {
      await this.settleQuietly(messageId, 'failed');
      return {
        status: 'refused',
        code: !group
          ? 'NOT_FOUND'
          : !group.waGroupId
            ? 'GROUP_NOT_READY'
            : !group.channelId
              ? 'NUMBER_REMOVED'
              : 'CONTACT_REMOVED',
        messageId,
      };
    }
    const { channelId, contactId, waGroupId } = group;

    let consent: ConsentAnswer;
    try {
      consent = await this.deps.consent(contactId);
    } catch (err) {
      throw await notSent(err);
    }
    if (!consent.allowed && consent.reason) {
      await this.settleQuietly(messageId, 'blocked');
      return { status: 'blocked', reason: consent.reason };
    }
    try {
      await input.beforeGateway?.(messageId);
    } catch (err) {
      throw await notSent(err);
    }

    let sent: { waMessageId: string };
    try {
      sent = await api.sendGroupText(channelId, waGroupId, input.text);
    } catch (err) {
      // As sendFromCrm: an echo that already settled the row 'sent' means
      // WhatsApp has it, and reporting a failure would invite a resend.
      const echoed = await this.echoedSent(messageId);
      if (echoed !== null)
        throw new SubmissionGroupSentNotRecordedError(messageId, echoed, err);
      if (!(await this.settleQuietly(messageId, 'failed'))) {
        const late = await this.echoedSent(messageId);
        if (late !== null)
          throw new SubmissionGroupSentNotRecordedError(messageId, late, err);
      }
      if (
        isDefiniteSendRefusal(err) ||
        err instanceof SubmissionGroupChannelError ||
        err instanceof SubmissionGroupNotAttemptedError
      )
        throw new SubmissionGroupSystemNotSentError(messageId, err);
      throw new SubmissionGroupSendUnconfirmedError(messageId, err);
    }
    if (!(await this.settleSent(messageId, sent.waMessageId))) {
      throw new SubmissionGroupSentNotRecordedError(
        messageId,
        sent.waMessageId,
        new Error(`message ${messageId} is no longer pending`)
      );
    }
    return { status: 'sent', messageId, waMessageId: sent.waMessageId };
  }

  /**
   * Settles an accepted send 'sent'. A settle that throws is retried once;
   * a second failure (a throw, or the row no longer pending because the
   * first attempt may have landed) is SubmissionGroupSentNotRecordedError,
   * never a generic error, because the message is already in WhatsApp.
   * A row found no longer pending is re-read: the gateway's echo of this very
   * send (inbound.ts) or the first attempt may already have settled it
   * 'sent' with this id, and that is a success.
   */
  private async settleSent(
    messageId: string,
    waMessageId: string
  ): Promise<boolean> {
    const { store } = this.deps;
    let settled: boolean;
    let first: unknown = null;
    try {
      settled = await store.settleSend(messageId, 'sent', waMessageId);
    } catch (err) {
      first = err;
      this.log.warn('sent group message could not be settled; retrying', {
        messageId,
        err: errText(err),
      });
      try {
        settled = await store.settleSend(messageId, 'sent', waMessageId);
      } catch (retryErr) {
        throw new SubmissionGroupSentNotRecordedError(
          messageId,
          waMessageId,
          retryErr
        );
      }
    }
    if (settled) return true;
    if (await this.alreadySent(messageId, waMessageId)) return true;
    if (first !== null)
      throw new SubmissionGroupSentNotRecordedError(
        messageId,
        waMessageId,
        first
      );
    return false;
  }

  /** True if the row is already 'sent' with this WhatsApp id; a failed read is false. */
  private async alreadySent(
    messageId: string,
    waMessageId: string
  ): Promise<boolean> {
    try {
      const state = await this.deps.store.sendState(messageId);
      return state?.sendStatus === 'sent' && state.waMessageId === waMessageId;
    } catch (err) {
      this.log.warn('settled group message could not be re-read', {
        messageId,
        err: errText(err),
      });
      return false;
    }
  }

  /** The WhatsApp id of a row already settled 'sent'; null otherwise, or when the read fails. */
  private async echoedSent(messageId: string): Promise<string | null> {
    try {
      const state = await this.deps.store.sendState(messageId);
      return state?.sendStatus === 'sent' ? (state.waMessageId ?? '') : null;
    } catch (err) {
      this.log.warn(
        'group message could not be re-read after a gateway error',
        {
          messageId,
          err: errText(err),
        }
      );
      return null;
    }
  }

  /** Settles a row on an error path without masking the original error. */
  private async settleQuietly(
    messageId: string,
    status: 'blocked' | 'failed'
  ): Promise<boolean> {
    try {
      return await this.deps.store.settleSend(messageId, status);
    } catch (err) {
      this.log.warn('pending group message could not be settled', {
        messageId,
        status,
        err: errText(err),
      });
      return false;
    }
  }

  /** Ends the group when due and closes the WhatsApp group; retries a close that failed earlier. */
  async endIfDue(input: {
    groupId: string;
    status: string;
    lastActivityAt: Date;
    idleDays: number | null;
    now: Date;
    finalList?: readonly string[];
  }): Promise<EndResult> {
    const { store } = this.deps;
    let group = await store.get(input.groupId);
    if (!group) throw new Error(`submission group ${input.groupId} not found`);
    const none = { closed: false, closeError: null, closeDeferred: false };
    let reason: string | null = null;
    let ended = false;
    if (group.status === 'ACTIVE') {
      const d = shouldEnd({
        status: input.status,
        lastActivityAt: input.lastActivityAt,
        idleDays: input.idleDays,
        now: input.now,
        ...(input.finalList ? { finalList: input.finalList } : {}),
      });
      if (!d.end) return { ended: false, reason: null, ...none };
      reason = d.reason;
      ended = await store.end(group.id, d.reason);
      group = (await store.get(group.id)) ?? group;
    }
    return this.closeEnded(group, ended, reason);
  }

  /** Ends the group now (an admin's manual end, reason e.g. 'MANUAL') and closes the WhatsApp group. */
  async endNow(groupId: string, reason: string): Promise<EndResult> {
    const { store } = this.deps;
    let group = await store.get(groupId);
    if (!group) throw new Error(`submission group ${groupId} not found`);
    let ended = false;
    if (group.status === 'ACTIVE') {
      ended = await store.end(group.id, reason);
      group = (await store.get(group.id)) ?? group;
    }
    return this.closeEnded(group, ended, ended ? reason : null);
  }

  /** Cron: retries the WhatsApp close of an ENDED group (deferred or failed earlier); never ends anything. */
  async retryClose(groupId: string): Promise<EndResult> {
    const group = await this.deps.store.get(groupId);
    if (!group) throw new Error(`submission group ${groupId} not found`);
    return this.closeEnded(group, false, null);
  }

  /** The close step: an ENDED group's WhatsApp group is closed once no 'out' row is pending. */
  private async closeEnded(
    group: SubmissionGroup,
    ended: boolean,
    reason: string | null
  ): Promise<EndResult> {
    const { store } = this.deps;
    const none = { closed: false, closeError: null, closeDeferred: false };
    // A 'none' group (136) has no WhatsApp group to close.
    if (
      group.waMode === 'none' ||
      group.status !== 'ENDED' ||
      group.waGroupId === null
    )
      return { ended, reason, ...none };
    if (group.waClosedAt !== null)
      return { ended, reason, ...none, closed: true };
    // ENDED: no new 'out' row can be written, so the pending count only falls. A send begun before the end completes
    // (and is stored) before the WhatsApp group is closed.
    // The number was removed (115 detaches the group): nothing can close it any more.
    if (group.channelId === null)
      return { ended, reason, ...none, closeError: 'number_removed' };
    // 170: after a final status the group stays open CLOSE_HOLD_DAYS so the
    // customer still gets the closing update; the cron's close retry
    // (listUnclosedEnded) closes it once the hold is over. An unreadable
    // hold keeps the group open: closing early cannot be undone.
    let holdUntil: Date | null;
    try {
      holdUntil = await store.closeHoldUntil(group.id);
    } catch (err) {
      this.log.warn('close hold could not be read; close deferred', {
        groupId: group.id,
        err: errText(err),
      });
      return { ended, reason, ...none, closeDeferred: true };
    }
    if (
      holdUntil !== null &&
      holdUntil.getTime() > (this.deps.now?.() ?? new Date()).getTime()
    )
      return { ended, reason, ...none, closeDeferred: true };
    if ((await store.countPendingOut(group.id)) > 0)
      return { ended, reason, ...none, closeDeferred: true };
    try {
      // Somebody WhatsApp will not take out (a hidden number) must not keep
      // our number in the group, and the cron asking, for good.
      const due = holdUntil ?? group.endedAt;
      const leaveAnyway =
        due !== null &&
        (this.deps.now?.() ?? new Date()).getTime() - due.getTime() >
          CLOSE_GIVE_UP_MS;
      await this.deps.api.closeGroup(group.channelId, group.waGroupId, {
        leaveAnyway,
      });
    } catch (err) {
      // Nothing was called: a disconnected number answers 404 for every group, which would read as closed.
      if (err instanceof SubmissionGroupNumberDisconnectedError)
        return {
          ended,
          reason,
          ...none,
          closeDeferred: true,
          numberDown: true,
        };
      const msg = errText(err);
      await store.recordWaCloseError(group.id, msg);
      return {
        ended,
        reason,
        ...none,
        closeError: msg,
        ...(isNumberFailure(err) ? { numberDown: true as const } : {}),
      };
    }
    await store.markWaClosed(group.id);
    return { ended, reason, ...none, closed: true };
  }

  /**
   * Settles as 'failed' every 'out' row pending for longer than `olderThanMs`, so a sender that died before
   * settling cannot defer a WhatsApp close forever. `olderThanMs` must exceed the longest gateway send.
   */
  async sweepStalePending(input: {
    olderThanMs: number;
    now?: Date;
  }): Promise<{ failed: string[] }> {
    const now = input.now ?? this.deps.now?.();
    return {
      failed: await this.deps.store.failStalePending(input.olderThanMs, now),
    };
  }

  /** Archive view: who may read is decided in SQL from the user id; no audit row, no messages. */
  async viewArchive(input: {
    groupId: string;
    userId: string;
  }): Promise<ArchiveResult> {
    const now = this.deps.now?.();
    return this.deps.store.readArchive(input.groupId, input.userId, {
      ...(now ? { now } : {}),
      windowDays:
        this.deps.archiveSupervisorWindowDays ??
        DEFAULT_ARCHIVE_SUPERVISOR_WINDOW_DAYS,
    });
  }
}
