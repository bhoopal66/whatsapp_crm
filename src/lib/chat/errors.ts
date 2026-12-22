/**
 * Errors from the chat RPCs and tables → one `ChatError` shape.
 *
 * Ported from the 014b package. Migration 087 raises these SQLSTATEs:
 * 42501 forbidden (also "permission denied" from privileges), P0002 not
 * found, 22023 / 23514 invalid argument or rule, CH001 internal chat
 * disabled. The server adds 22P02 / 22001 / 22004 / 23502 (invalid
 * input), 23505 (unique violation — a duplicate channel name) and
 * 40001 / 40P01 (conflict). PostgREST passes the SQLSTATE through as
 * `error.code`.
 *
 * `key` is a stable, finer-grained reason for the UI to translate. It is
 * derived from the wording 087 raises, so a reworded RAISE in a later
 * migration degrades to the coarse key for its code, never to a wrong one.
 */

export type ChatErrorCode =
  'FORBIDDEN' | 'NOT_FOUND' | 'DISABLED' | 'INVALID' | 'CONFLICT' | 'UNKNOWN';

export type ChatErrorKey =
  // coarse, one per code
  | 'forbidden'
  | 'notFound'
  | 'disabled'
  | 'invalid'
  | 'conflict'
  | 'unknown'
  // finer reasons
  | 'notWorkspaceMember'
  | 'notChannelMember'
  | 'archived'
  | 'guestRestricted'
  | 'notAuthor'
  | 'messageDeleted'
  | 'adminRequired'
  | 'cannotShare'
  | 'attachmentMissing'
  | 'attachmentInvalid'
  | 'fileTooLarge'
  | 'tooManyFiles'
  | 'uploadFailed'
  | 'dmSize'
  | 'lastAdmin'
  | 'lastMember'
  | 'dmPair'
  | 'pinLimit'
  | 'reasonRequired'
  | 'threadInvalid'
  | 'bodyLength'
  | 'duplicateName'
  // 091's channel administration
  | 'nameLength'
  | 'topicLength'
  | 'removeSelf'
  | 'notManageable'
  // 143's DM rules
  | 'dmNotAllowed'
  // 157's role permissions and posting rules, 158's sensitive-data guard
  | 'permissionDenied'
  | 'postingRestricted'
  | 'repliesRestricted'
  | 'mentionEveryoneRestricted'
  | 'editWindowClosed'
  | 'deleteWindowClosed'
  | 'sensitiveData'
  // posting restrictions and channel audiences (migrations in progress)
  | 'restrictedPosting'
  | 'audienceHidesYou'
  // 159's restricted channels
  | 'outsideAudience'
  // 160's posting timeout: the end time was refused
  | 'restrictEndInvalid'
  // 172's channel delete
  | 'channelDeleteDenied'
  | 'channelDeleteMismatch'
  // 468's change of type
  | 'guestsInChannel'
  // 401's shared WhatsApp history (keyed on the HINT, not the wording)
  | 'clientIdRequired'
  | 'clientIdReused'
  | 'historyNotShareable'
  | 'historyNotReady'
  | 'historyNoDm'
  | 'historyGuestInChannel';

export class ChatError extends Error {
  override readonly name = 'ChatError';
  constructor(
    readonly code: ChatErrorCode,
    readonly key: ChatErrorKey,
    message: string,
    readonly sqlState?: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
  }
}

const BY_SQLSTATE: Record<string, ChatErrorCode> = {
  '42501': 'FORBIDDEN',
  P0002: 'NOT_FOUND',
  CH001: 'DISABLED',
  '22023': 'INVALID',
  '23514': 'INVALID',
  '22P02': 'INVALID',
  '22001': 'INVALID',
  '22004': 'INVALID',
  '23502': 'INVALID',
  '23505': 'CONFLICT',
  '40001': 'CONFLICT',
  '40P01': 'CONFLICT',
};

const COARSE_KEY: Record<ChatErrorCode, ChatErrorKey> = {
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'notFound',
  DISABLED: 'disabled',
  INVALID: 'invalid',
  CONFLICT: 'conflict',
  UNKNOWN: 'unknown',
};

/** Message wording → finer key, checked in order within the code. */
const FINE_KEYS: Partial<Record<ChatErrorCode, [RegExp, ChatErrorKey][]>> = {
  FORBIDDEN: [
    // 157/158 first: "only channel admins can post here" would otherwise
    // read as adminRequired below.
    [/your role may not/i, 'permissionDenied'],
    [/only channel admins can post here/i, 'postingRestricted'],
    [/outside this channel's audience/i, 'outsideAudience'],
    [/only channel admins can reply in threads here/i, 'repliesRestricted'],
    [/you may not notify everyone/i, 'mentionEveryoneRestricted'],
    [/the edit window has passed/i, 'editWindowClosed'],
    [/the delete window has passed/i, 'deleteWindowClosed'],
    [/contains sensitive data/i, 'sensitiveData'],
    [/restricted from posting/i, 'restrictedPosting'],
    [/direct messages between these people are turned off/i, 'dmNotAllowed'],
    [/you may not delete this channel/i, 'channelDeleteDenied'],
    [/channel is archived/i, 'archived'],
    [/not a member of this channel/i, 'notChannelMember'],
    [
      /not a member of this workspace|not an active member|no authenticated user/i,
      'notWorkspaceMember',
    ],
    [/cannot share this (conversation|call)/i, 'cannotShare'],
    [/only the author can edit/i, 'notAuthor'],
    [/message was deleted/i, 'messageDeleted'],
    [/bank guests are in this channel/i, 'guestsInChannel'],
    [/bank guests?/i, 'guestRestricted'],
    [
      /owner(\/admin)? role required|owner or admin role required|only (the author or a workspace owner\/admin|channel admins)/i,
      'adminRequired',
    ],
  ],
  NOT_FOUND: [[/was not uploaded/i, 'attachmentMissing']],
  INVALID: [
    [/confirmation does not match the channel name/i, 'channelDeleteMismatch'],
    [/2 to 8 members/i, 'dmSize'],
    [/last admin/i, 'lastAdmin'],
    [/last member/i, 'lastMember'],
    [/DM between two people cannot be left/i, 'dmPair'],
    [/at most 100 pins/i, 'pinLimit'],
    [/attachment/i, 'attachmentInvalid'],
    [/reason of at least 5 characters|a reason is required/i, 'reasonRequired'],
    [/would hide this channel from you/i, 'audienceHidesYou'],
    [
      /the end must be in the future and at most 30 days/i,
      'restrictEndInvalid',
    ],
    [/one level of threading|same channel as its root/i, 'threadInvalid'],
    [/internal_messages_body_len/i, 'bodyLength'],
    [/chat_channels_name_check/i, 'nameLength'],
    [/chat_channels_topic_check/i, 'topicLength'],
    [/use chat_leave_channel/i, 'removeSelf'],
    [/only team and private channels/i, 'notManageable'],
  ],
  CONFLICT: [[/chat_channels_name_uq/i, 'duplicateName']],
};

/**
 * HINT → code and key, for the functions that raise one (401). A hint is
 * the contract, so it wins over the wording, but only with the SQLSTATE
 * it is raised with: the same word under another code is not ours.
 */
const BY_HINT: Record<string, [string, ChatErrorCode, ChatErrorKey]> = {
  CLIENT_ID_REQUIRED: ['22023', 'INVALID', 'clientIdRequired'],
  CLIENT_ID_REUSED: ['22023', 'INVALID', 'clientIdReused'],
  NOT_ALLOWED: ['42501', 'FORBIDDEN', 'historyNotShareable'],
  // 55000 is in no other chat refusal, so it is not in BY_SQLSTATE.
  IMPORT_NOT_DONE: ['55000', 'INVALID', 'historyNotReady'],
  DM_NOT_ALLOWED: ['42501', 'FORBIDDEN', 'historyNoDm'],
  GUEST_IN_CHANNEL: ['42501', 'FORBIDDEN', 'historyGuestInChannel'],
};

function fineKey(code: ChatErrorCode, message: string): ChatErrorKey {
  for (const [re, key] of FINE_KEYS[code] ?? []) {
    if (re.test(message)) return key;
  }
  return COARSE_KEY[code];
}

/**
 * Any error from a supabase-js call (a PostgrestError, a thrown fetch
 * failure, …) → ChatError. Unrecognised codes become UNKNOWN with the
 * original kept as `cause`, so callers handle exactly one error type.
 */
export function toChatError(err: unknown): ChatError {
  if (err instanceof ChatError) return err;
  const rawCode = (err as { code?: unknown } | null)?.code;
  const sqlState = typeof rawCode === 'string' && rawCode ? rawCode : undefined;
  const rawMessage = (err as { message?: unknown } | null)?.message;
  const message =
    typeof rawMessage === 'string' && rawMessage ? rawMessage : String(err);
  const rawHint = (err as { hint?: unknown } | null)?.hint;
  const byHint =
    typeof rawHint === 'string' && Object.hasOwn(BY_HINT, rawHint)
      ? BY_HINT[rawHint]
      : undefined;
  if (byHint && byHint[0] === sqlState)
    return new ChatError(byHint[1], byHint[2], message, sqlState, {
      cause: err,
    });
  const code: ChatErrorCode = (sqlState && BY_SQLSTATE[sqlState]) || 'UNKNOWN';
  return new ChatError(code, fineKey(code, message), message, sqlState, {
    cause: err,
  });
}
