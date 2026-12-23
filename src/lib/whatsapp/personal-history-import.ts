/**
 * The one-time import of a personal number's phone history (migration
 * 191): every one-to-one chat on the person's own WhatsApp, as far back
 * as the gateway reads, text only, filed into that person's personal
 * chats.
 *
 * A job is one `personal_history_imports` row per personal OpenWA
 * number, worked in leased ticks (`claim_personal_history_import`):
 * list the phone's chats once into `personal_history_import_chats`,
 * then read each chat's history newest chat first until the tick's
 * budget is spent. Rows go in through `import_history_rows`, which
 * dedupes on `(conversation_id, message_id)` and touches neither unread
 * nor status. Nothing here runs the inbound pipeline: imported messages
 * start no flow, automation, AI reply, bell, push or webhook.
 *
 * The gateway is shared with the number's live traffic, so chats are
 * read one at a time with a pause between them. A deep history read
 * has no cursor and can take minutes; a timeout only stops our wait,
 * so a retry asks for fewer messages (2000 → 500 → 100) rather than
 * the same read again.
 *
 * Media come in as text placeholders ("[photo]"). Once no chat is left
 * to read, the job's media phase (378) puts the real files back, one
 * imported chat at a time (`recoverChatMedia`), before the job is done.
 * A finished job of a connected number with chats the phase never ran
 * on is reopened for it. Before 378 is applied its columns do not
 * exist: the phase is then skipped and the import runs as it did.
 */

import { findExistingContact } from '@/lib/contacts/dedupe';
import { boundStoredText } from '@/lib/text/linear';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  CHANNEL_COLUMNS,
  toChannel,
  type ChannelRow,
  type WhatsAppChannel,
} from './channels';
import { contactCardsText, parseVcard } from './contact-card';
import {
  findOrCreateContact,
  findOrCreatePersonalChat,
} from './inbound-pipeline';
import {
  OpenWAError,
  getChatHistory,
  getContactPhone,
  getSession,
  listChats,
  type OpenWAChatSummary,
  type OpenWAHistoryMessage,
} from './openwa-api';
import {
  HISTORY_LIMIT,
  MediaRecoveryReadError,
  isRetryableRecoveryError,
  recoverChatMedia,
} from './personal-media-recovery';
import { isLiveMember } from './personal-owner';
import { normalizePhone } from './phone-utils';
import { sanitizePayload } from './webhook-inbox';

// ============================================================
// Mapping (pure)
// ============================================================

/** One element of `import_history_rows`' jsonb array. */
export interface HistoryRow {
  sender_type: 'agent' | 'customer';
  sender_id: string | null;
  content_type: 'text';
  content_text: string;
  message_id: string;
  status: 'sent' | 'delivered';
  provider: 'openwa';
  channel_id: string;
  created_at: string;
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** A placeholder, then the caption on the next line when there is one. */
function withCaption(label: string, caption: string): string {
  return caption ? `${label}\n${caption}` : label;
}

/** The text a history message is stored as, or null to leave it out. */
export function historyText(msg: OpenWAHistoryMessage): string | null {
  const body = trimmed(msg.body);
  switch (msg.type) {
    case 'text':
      return body || null;
    case 'image':
      return withCaption('[photo]', body);
    case 'video':
      return withCaption('[video]', body);
    case 'document':
      return withCaption('[document]', body);
    case 'audio':
      return '[audio]';
    case 'voice':
      return '[voice note]';
    case 'sticker':
      return '[sticker]';
    case 'location': {
      const place =
        trimmed(msg.location?.description) || trimmed(msg.location?.address);
      return place ? `[location: ${place}]` : '[location]';
    }
    // whatsapp-web.js puts a shared card's vCard in `body`, as live.
    case 'contact': {
      const card = body ? parseVcard(body) : null;
      return card ? contactCardsText([card]) : null;
    }
    case 'poll': {
      const name = trimmed(msg.poll?.name);
      return name ? `[poll: ${name}]` : '[poll]';
    }
    case 'call':
      return '[call]';
    // revoked, order, product, unknown and anything newer: nothing to show.
    default:
      return null;
  }
}

/**
 * One phone-history message → an `import_history_rows` row, or null
 * when there is nothing to store. The owner's own messages become
 * agent rows sent by the owner; the other side's, customer rows.
 */
export function historyMessageToRow(
  msg: OpenWAHistoryMessage,
  ctx: { ownerId: string; channelId: string }
): HistoryRow | null {
  if (!msg || typeof msg.id !== 'string' || !msg.id) return null;
  if (typeof msg.timestamp !== 'number' || !Number.isFinite(msg.timestamp)) {
    return null;
  }
  const text = historyText(msg);
  if (!text) return null;
  const fromMe = msg.fromMe === true;
  return {
    sender_type: fromMe ? 'agent' : 'customer',
    sender_id: fromMe ? ctx.ownerId : null,
    content_type: 'text',
    content_text: boundStoredText(text),
    message_id: msg.id,
    status: fromMe ? 'sent' : 'delivered',
    provider: 'openwa',
    channel_id: ctx.channelId,
    created_at: new Date(msg.timestamp * 1000).toISOString(),
  };
}

/** Only one-to-one chats with a person are imported. */
export function isImportableChat(chat: OpenWAChatSummary): boolean {
  return (
    chat.kind === 'individual' &&
    !chat.isGroup &&
    (chat.id.endsWith('@c.us') || chat.id.endsWith('@lid'))
  );
}

// ============================================================
// The tick
// ============================================================

export const CHAT_PAGE = 1000;
/** A phone with more chats than this is listed no further. */
export const MAX_CHAT_PAGES = 20;
export const FIRST_LIMIT = 2000;
/** The next `limit` after a failed read of `limit`. */
export const LIMIT_STEPS: Record<number, number> = { 2000: 500, 500: 100 };
export const MIN_LIMIT = 100;
export const MAX_ATTEMPTS = 3;
/**
 * The media phase's tries per chat, and each try's history window by
 * the attempts already spent. A timed-out read leaves the gateway
 * downloading, so the second try repeats the full window on its warm
 * cache; a chat that still times out has too much media for one read,
 * so later tries ask for less rather than failing with nothing stored.
 */
const MEDIA_MAX_ATTEMPTS = 4;
const MEDIA_WINDOWS = [HISTORY_LIMIT, HISTORY_LIMIT, 40, 15];
/**
 * A chat's media phase is still owed: never run, or failed with tries
 * left (a chat failed before the windows stepped down gets its last
 * try; a terminal failure has `MEDIA_MAX_ATTEMPTS` spent).
 */
const MEDIA_PENDING = 'media_status.is.null,media_status.eq.failed';

function mediaWindow(attempts: number): number {
  return MEDIA_WINDOWS[
    Math.min(Math.max(attempts, 0), MEDIA_WINDOWS.length - 1)
  ];
}
export const ROW_BATCH = 500;
/** No history read is started with less time left than this. */
export const MIN_READ_MS = 10_000;
export const READ_MARGIN_MS = 5_000;
export const MAX_READ_MS = 40_000;
export const PENDING_PAGE = 25;

export interface PersonalHistoryImportTickOptions {
  /** Wall time this tick may use. */
  budgetMs: number;
  /** Clock, for tests. */
  now?: () => number;
  /** The pause between two chats (gateway shared with live traffic). */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PersonalHistoryImportTickResult {
  enqueued: number;
  /** The job worked this tick, if any. */
  configId: string | null;
  status: string | null;
  chatsDone: number;
  messagesImported: number;
}

interface ImportRow {
  config_id: string;
  account_id: string;
  user_id: string;
  status: string;
  chats_total: number | null;
  chats_done: number | null;
  messages_imported: number | null;
  created_at?: string | null;
}

interface ImportChatRow {
  chat_id: string;
  name: string | null;
  attempts: number | null;
  next_limit: number | null;
}

interface MediaChatRow {
  chat_id: string;
  conversation_id: string | null;
  media_attempts: number | null;
  media_recovered: number | null;
}

/** Stops the tick; the message is recorded on the job. */
class StopTick extends Error {}

/**
 * Whether 378's columns are missing, for this tick. The first read or
 * write that finds them missing turns the media phase off and logs once.
 */
interface MediaSwitch {
  off: boolean;
}

/**
 * Postgres' undefined_column (a read or filter naming a column 378 adds)
 * or PostgREST's unknown column in a write (PGRST204).
 */
function isUndefinedColumn(
  error: { code?: string } | null | undefined
): boolean {
  return error?.code === '42703' || error?.code === 'PGRST204';
}

function mediaColumnsMissing(media: MediaSwitch): void {
  if (media.off) return;
  media.off = true;
  console.error(
    '[history-import] media phase skipped: migration 378 is not applied'
  );
}

/**
 * The database refused one chat's contact, chat or rows. That may be the
 * database's fault or this chat's, so it stops the tick, but a chat it
 * keeps happening to is given up on after MAX_ATTEMPTS.
 */
class ChatDbError extends StopTick {}

export function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.slice(0, 500);
}

/** A slow or failing gateway read, worth a smaller retry. */
export function isRetryableRead(err: unknown): boolean {
  return err instanceof OpenWAError && err.status >= 500;
}

/**
 * Errors that MAY mean the gateway cannot serve this number now. A
 * 400/409/404 from a per-chat call can equally be that one chat's
 * fault, so these are only suspects: `numberIsDown` decides.
 */
function isNumberUnavailableSuspect(err: unknown): boolean {
  return (
    err instanceof OpenWAError &&
    (err.isAuthError ||
      err.isSessionNotFound ||
      err.status === 400 ||
      err.status === 409 ||
      err.isPacingLimited ||
      err.isThrottled)
  );
}

/**
 * The number is down only on session-level evidence: a refusal for its key,
 * its pacing or the gateway's request limit, or a failing session probe. Otherwise a 4xx belongs to the
 * one chat that raised it, which must not stall the newest-first queue.
 */
export async function numberIsDown(
  err: unknown,
  channel: WhatsAppChannel
): Promise<boolean> {
  if (!isNumberUnavailableSuspect(err)) return false;
  if (
    err instanceof OpenWAError &&
    (err.isAuthError || err.isPacingLimited || err.isThrottled)
  ) {
    return true;
  }
  try {
    await getSession({
      apiKey: channel.accessToken,
      sessionId: channel.phoneNumberId,
      timeoutMs: 10_000,
    });
    return false;
  } catch {
    return true;
  }
}

/**
 * Enqueue a job for every linked personal OpenWA number that has none
 * yet, and reopen the finished jobs of those numbers that still have
 * chats waiting for their media phase; returns how many rows the
 * enqueue offered.
 */
async function enqueue(
  admin: SupabaseClient,
  media: MediaSwitch
): Promise<number> {
  const { data, error } = await admin
    .from('whatsapp_config')
    .select('id, account_id, user_id')
    .eq('is_personal', true)
    .eq('provider', 'openwa')
    .eq('status', 'connected')
    .not('connected_at', 'is', null);
  if (error) throw new StopTick(`enqueue: ${error.message}`);
  const rows = (
    (data ?? []) as Array<{
      id: string;
      account_id: string;
      user_id: string | null;
    }>
  )
    .filter((r) => r.user_id)
    .map((r) => ({
      config_id: r.id,
      account_id: r.account_id,
      user_id: r.user_id,
      status: 'queued',
    }));
  if (rows.length === 0) return 0;
  const { error: insertError } = await admin
    .from('personal_history_imports')
    .upsert(rows, { onConflict: 'config_id', ignoreDuplicates: true });
  if (insertError) throw new StopTick(`enqueue: ${insertError.message}`);
  await reopenForMedia(
    admin,
    rows.map((r) => r.config_id),
    media
  );
  return rows.length;
}

/**
 * Reopen the finished jobs among `configIds` (connected numbers only)
 * that have an imported chat whose media phase is still owed: finished
 * before the phase existed, or before 378 was applied, or failed with
 * tries left (`MEDIA_PENDING`). A number that is
 * disconnected is not listed, so its job is reopened once it is linked
 * again. One read of the finished jobs, one of their chats, one write.
 */
async function reopenForMedia(
  admin: SupabaseClient,
  configIds: string[],
  media: MediaSwitch
): Promise<void> {
  if (configIds.length === 0 || media.off) return;
  const { data: jobs, error: jobsError } = await admin
    .from('personal_history_imports')
    .select('config_id')
    .in('config_id', configIds)
    .eq('status', 'done');
  if (jobsError) throw new StopTick(`reopen: ${jobsError.message}`);
  const finished = ((jobs ?? []) as Array<{ config_id: string }>).map(
    (j) => j.config_id
  );
  if (finished.length === 0) return;

  const { data: chats, error: chatsError } = await admin
    .from('personal_history_import_chats')
    .select('config_id')
    .in('config_id', finished)
    .eq('status', 'done')
    .gt('messages_imported', 0)
    .or(MEDIA_PENDING)
    .lt('media_attempts', MEDIA_MAX_ATTEMPTS)
    .limit(CHAT_PAGE);
  if (chatsError) {
    if (isUndefinedColumn(chatsError)) {
      mediaColumnsMissing(media);
      return;
    }
    throw new StopTick(`reopen: ${chatsError.message}`);
  }
  const reopen = [
    ...new Set(
      ((chats ?? []) as Array<{ config_id: string }>).map((c) => c.config_id)
    ),
  ];
  if (reopen.length === 0) return;

  // `running`, not `queued`: the chats are listed already.
  const { error: reopenError } = await admin
    .from('personal_history_imports')
    .update({
      status: 'running',
      finished_at: null,
      lease_until: null,
      updated_at: new Date().toISOString(),
    })
    .in('config_id', reopen)
    .eq('status', 'done');
  if (reopenError) throw new StopTick(`reopen: ${reopenError.message}`);
}

/**
 * One tick of the import: enqueue new personal numbers, claim one job,
 * and work it until `budgetMs` is spent. Never throws; a failure is
 * logged and recorded on the job's `last_error`, and the lease is
 * always released.
 */
/**
 * How long a job paused on a disconnected number, or stopped by an error,
 * steps aside. The claim
 * takes the oldest open job, paused ones included, one per tick: with
 * the lease released at once, a number logged out for hours was claimed
 * every minute and every newer job (a person who just linked) waited
 * behind it, `queued` at 0 of 0, for as long as that phone stayed out.
 */
export const PAUSED_RETRY_MS = 5 * 60_000;

export async function runPersonalHistoryImportTick(
  admin: SupabaseClient,
  opts: PersonalHistoryImportTickOptions
): Promise<PersonalHistoryImportTickResult> {
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const pauseMs = opts.pauseMs ?? 1_000;
  const deadline = now() + opts.budgetMs;
  const result: PersonalHistoryImportTickResult = {
    enqueued: 0,
    configId: null,
    status: null,
    chatsDone: 0,
    messagesImported: 0,
  };

  const media: MediaSwitch = { off: false };
  try {
    result.enqueued = await enqueue(admin, media);
  } catch (err) {
    // A failed enqueue still lets an existing job progress.
    console.error('[history-import] enqueue failed:', errorText(err));
  }

  let job: ImportRow;
  try {
    const { data, error } = await admin.rpc('claim_personal_history_import', {
      p_lease_seconds: Math.ceil(opts.budgetMs / 1000) + 30,
    });
    if (error) throw new Error(error.message);
    const claimed = (Array.isArray(data) ? data[0] : data) as
      ImportRow | null | undefined;
    if (!claimed) return result;
    job = claimed;
  } catch (err) {
    console.error('[history-import] claim failed:', errorText(err));
    return result;
  }

  result.configId = job.config_id;
  const state = {
    status: job.status,
    chatsTotal: job.chats_total ?? 0,
    chatsDone: job.chats_done ?? 0,
    messagesImported: job.messages_imported ?? 0,
    lastError: undefined as string | null | undefined,
    finishedAt: undefined as string | undefined,
  };

  try {
    await work(admin, job, state, {
      now,
      deadline,
      sleep,
      pauseMs,
      result,
      media,
    });
  } catch (err) {
    state.lastError = errorText(err);
    console.error(
      '[history-import] job',
      job.config_id,
      'stopped:',
      state.lastError
    );
  }

  // Always release the lease, with whatever progress was made; a job
  // paused on a disconnected number or stopped by an error keeps it a
  // while so the next job in
  // line gets the following ticks (PAUSED_RETRY_MS).
  const patch: Record<string, unknown> = {
    status: state.status,
    chats_total: state.chatsTotal,
    chats_done: state.chatsDone,
    messages_imported: state.messagesImported,
    lease_until:
      state.status === 'paused' || state.lastError
        ? new Date(now() + PAUSED_RETRY_MS).toISOString()
        : null,
    updated_at: new Date(now()).toISOString(),
  };
  if (state.lastError !== undefined) patch.last_error = state.lastError;
  if (state.finishedAt) patch.finished_at = state.finishedAt;
  const { error: releaseError } = await admin
    .from('personal_history_imports')
    .update(patch)
    .eq('config_id', job.config_id);
  if (releaseError) {
    console.error(
      '[history-import] release failed:',
      job.config_id,
      releaseError.message
    );
  }

  result.status = state.status;
  return result;
}

interface JobState {
  status: string;
  chatsTotal: number;
  chatsDone: number;
  messagesImported: number;
  lastError: string | null | undefined;
  finishedAt: string | undefined;
}

interface WorkCtx {
  now: () => number;
  deadline: number;
  sleep: (ms: number) => Promise<void>;
  pauseMs: number;
  result: PersonalHistoryImportTickResult;
  media: MediaSwitch;
}

async function work(
  admin: SupabaseClient,
  job: ImportRow,
  state: JobState,
  ctx: WorkCtx
): Promise<void> {
  const { data: row, error } = await admin
    .from('whatsapp_config')
    .select(`${CHANNEL_COLUMNS}, connected_at`)
    .eq('id', job.config_id)
    .maybeSingle();
  if (error) throw new StopTick(`config: ${error.message}`);
  // Deleted between claim and now: the cascade takes the job with it.
  if (!row) return;
  const channel = toChannel(row as unknown as ChannelRow);
  if (
    !channel.isPersonal ||
    channel.provider !== 'openwa' ||
    channel.status !== 'connected'
  ) {
    state.status = 'paused';
    return;
  }

  // The owner left: read nothing more of their phone.
  let ownerLive: boolean;
  try {
    ownerLive = await isLiveMember(
      admin,
      job.account_id,
      channel.personalUserId
    );
  } catch (err) {
    throw new StopTick(`owner: ${errorText(err)}`);
  }
  if (!ownerLive) {
    state.status = 'paused';
    return;
  }

  // A paused job lists again: listing is idempotent and cheap.
  if (
    state.status === 'queued' ||
    state.status === 'listing' ||
    state.status === 'paused'
  ) {
    state.status = 'listing';
    await listInto(admin, job, channel, state);
    state.status = 'running';
  }

  const ownerId = channel.personalUserId ?? job.user_id;
  const ownPhone = normalizePhone(channel.wabaId ?? '');
  let first = true;
  // Before each chat, of either phase: the pause between two chats, and
  // the read's timeout, or null when the tick has too little time left.
  const pace = async (): Promise<number | null> => {
    if (ctx.deadline - ctx.now() < MIN_READ_MS) return null;
    if (!first && ctx.pauseMs > 0) await ctx.sleep(ctx.pauseMs);
    first = false;
    const left = ctx.deadline - ctx.now();
    if (left < MIN_READ_MS) return null;
    return Math.min(left - READ_MARGIN_MS, MAX_READ_MS);
  };

  for (;;) {
    const { data: pending, error: pendingError } = await admin
      .from('personal_history_import_chats')
      .select('chat_id, name, attempts, next_limit')
      .eq('config_id', job.config_id)
      .eq('status', 'pending')
      .order('chat_ts', { ascending: false, nullsFirst: false })
      .limit(PENDING_PAGE);
    if (pendingError) throw new StopTick(`chats: ${pendingError.message}`);
    const chats = (pending ?? []) as ImportChatRow[];
    if (chats.length === 0) break;
    for (const chat of chats) {
      const timeoutMs = await pace();
      if (timeoutMs === null) return;
      await importChat(admin, job, channel, chat, state, ctx, {
        ownerId,
        ownPhone,
        timeoutMs,
      });
    }
  }

  const mediaDone = await mediaPhase(admin, job, channel, ctx, pace, {
    ownerId,
    ownPhone,
  });
  if (!mediaDone) return;
  state.status = 'done';
  state.lastError = null;
  state.finishedAt = new Date(ctx.now()).toISOString();
}

/**
 * The media phase: every imported chat, newest first, gets its media
 * placeholders replaced with the real files (`recoverChatMedia`), with
 * the text phase's pause and deadline. True when no chat is left for it
 * (or 378 is not applied); false when the tick ends first.
 */
async function mediaPhase(
  admin: SupabaseClient,
  job: ImportRow,
  channel: WhatsAppChannel,
  ctx: WorkCtx,
  pace: () => Promise<number | null>,
  args: { ownerId: string; ownPhone: string }
): Promise<boolean> {
  if (ctx.media.off) return true;
  for (;;) {
    const { data, error } = await admin
      .from('personal_history_import_chats')
      .select('chat_id, conversation_id, media_attempts, media_recovered')
      .eq('config_id', job.config_id)
      .eq('status', 'done')
      .gt('messages_imported', 0)
      .or(MEDIA_PENDING)
      .lt('media_attempts', MEDIA_MAX_ATTEMPTS)
      .order('chat_ts', { ascending: false, nullsFirst: false })
      .limit(PENDING_PAGE);
    if (error) {
      if (isUndefinedColumn(error)) {
        mediaColumnsMissing(ctx.media);
        return true;
      }
      throw new StopTick(`media chats: ${error.message}`);
    }
    const chats = (data ?? []) as MediaChatRow[];
    if (chats.length === 0) return true;
    for (const chat of chats) {
      const timeoutMs = await pace();
      if (timeoutMs === null) return false;
      const next = await recoverChat(admin, job, channel, chat, ctx, {
        ...args,
        timeoutMs,
      });
      if (next === 'off') return true;
      if (next === 'later') return false;
    }
  }
}

/**
 * One chat's media phase. 'next': go on; 'later': a retryable failure,
 * or the tick's deadline reached mid-chat (`partial`, no attempt spent),
 * so the phase ends for this tick and the chat is tried again in a
 * later one rather than seconds from now; 'off': 378 is missing.
 */
async function recoverChat(
  admin: SupabaseClient,
  job: ImportRow,
  channel: WhatsAppChannel,
  chat: MediaChatRow,
  ctx: WorkCtx,
  args: { ownerId: string; ownPhone: string; timeoutMs: number }
): Promise<'next' | 'later' | 'off'> {
  let patch: Record<string, unknown>;
  let next: 'next' | 'later' = 'next';
  try {
    const conversationId =
      chat.conversation_id ??
      (await existingPersonalChat(admin, job, channel, chat.chat_id, args));
    if (!conversationId) {
      patch = { media_status: 'none' };
    } else {
      const res = await recoverChatMedia({
        admin,
        channel,
        chatId: chat.chat_id,
        conversationId,
        liveSince: job.created_at ?? null,
        timeoutMs: args.timeoutMs,
        historyLimit: mediaWindow(chat.media_attempts ?? 0),
        deadline: ctx.deadline,
        now: ctx.now,
      });
      if (res.partial) {
        // The tick ran out mid-chat: keep what was stored, spend no
        // attempt, and leave the chat pending for the next tick.
        patch = {
          media_recovered: (chat.media_recovered ?? 0) + res.recovered,
          conversation_id: conversationId,
        };
        next = 'later';
      } else {
        patch =
          res.placeholders === 0
            ? { media_status: 'none', conversation_id: conversationId }
            : {
                media_status: 'done',
                media_recovered: (chat.media_recovered ?? 0) + res.recovered,
                conversation_id: conversationId,
              };
      }
    }
  } catch (err) {
    if (err instanceof StopTick || (await numberIsDown(err, channel)))
      throw err;
    const retryable = isRetryableRecoveryError(err);
    // A non-retryable failure spends every try: it never comes back.
    const attempts = retryable
      ? (chat.media_attempts ?? 0) + 1
      : MEDIA_MAX_ATTEMPTS;
    const retry = retryable && attempts < MEDIA_MAX_ATTEMPTS;
    // Chat ids spell out phone numbers: the job's id only.
    console.error(
      '[history-import] media phase failed:',
      job.config_id,
      errorText(err)
    );
    patch = retry
      ? { media_attempts: attempts }
      : { media_status: 'failed', media_attempts: attempts };
    if (retry) next = 'later';
  }
  const { error } = await patchChat(admin, job.config_id, chat.chat_id, patch);
  if (error) {
    if (isUndefinedColumn(error)) {
      mediaColumnsMissing(ctx.media);
      return 'off';
    }
    throw new StopTick(`chat update: ${error.message}`);
  }
  return next;
}

/**
 * The owner's existing personal chat with this chat's person, found
 * without creating anything (no contact, no chat); null when there is
 * none. A failed read is retryable.
 */
async function existingPersonalChat(
  admin: SupabaseClient,
  job: ImportRow,
  channel: WhatsAppChannel,
  chatId: string,
  args: { ownerId: string; ownPhone: string }
): Promise<string | null> {
  const phone = await resolveChatPhone(channel, chatId);
  if (!phone || phone === args.ownPhone) return null;
  const contact = await findExistingContact(admin, job.account_id, phone).catch(
    (err) => {
      throw new MediaRecoveryReadError(`contact lookup: ${errorText(err)}`);
    }
  );
  if (!contact) return null;
  // findOrCreatePersonalChat's lookup: the oldest of the owner's chats.
  const { data, error } = await admin
    .from('conversations')
    .select('id')
    .eq('account_id', job.account_id)
    .eq('contact_id', contact.id)
    .eq('personal_owner_id', args.ownerId)
    .order('created_at', { ascending: true })
    .limit(1);
  if (error) {
    throw new MediaRecoveryReadError(`personal chat lookup: ${error.message}`);
  }
  const row = (data ?? [])[0] as { id: string } | undefined;
  return row?.id ?? null;
}

/** Page the phone's chats into `personal_history_import_chats`. */
async function listInto(
  admin: SupabaseClient,
  job: ImportRow,
  channel: WhatsAppChannel,
  state: JobState
): Promise<void> {
  let total = 0;
  for (let page = 0; page < MAX_CHAT_PAGES; page++) {
    let chats: OpenWAChatSummary[];
    try {
      chats = await listChats({
        apiKey: channel.accessToken,
        sessionId: channel.phoneNumberId,
        limit: CHAT_PAGE,
        offset: page * CHAT_PAGE,
      });
    } catch (err) {
      throw new StopTick(`list chats: ${errorText(err)}`);
    }
    const rows = chats.filter(isImportableChat).map((c) => ({
      config_id: job.config_id,
      chat_id: c.id,
      name: c.name,
      chat_ts:
        c.timestamp !== null
          ? new Date(c.timestamp * 1000).toISOString()
          : null,
      status: 'pending',
    }));
    if (rows.length > 0) {
      const { error } = await admin
        .from('personal_history_import_chats')
        .upsert(sanitizePayload(rows) as typeof rows, {
          onConflict: 'config_id,chat_id',
          ignoreDuplicates: true,
        });
      if (error) throw new StopTick(`save chats: ${error.message}`);
    }
    total += rows.length;
    if (chats.length < CHAT_PAGE) break;
  }
  state.chatsTotal = total;
}

async function patchChat(
  admin: SupabaseClient,
  configId: string,
  chatId: string,
  patch: Record<string, unknown>
): Promise<{ error: { code?: string; message: string } | null }> {
  const { error } = await admin
    .from('personal_history_import_chats')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('config_id', configId)
    .eq('chat_id', chatId);
  return { error };
}

async function updateChat(
  admin: SupabaseClient,
  configId: string,
  chatId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const { error } = await patchChat(admin, configId, chatId, patch);
  if (error) throw new StopTick(`chat update: ${error.message}`);
}

/** The phone digits behind a chat id, or null when unknown. */
async function resolveChatPhone(
  channel: WhatsAppChannel,
  chatId: string
): Promise<string | null> {
  if (chatId.endsWith('@c.us')) {
    return normalizePhone(chatId.split('@')[0]) || null;
  }
  const phone = await getContactPhone({
    apiKey: channel.accessToken,
    sessionId: channel.phoneNumberId,
    contactId: chatId,
  });
  return phone ? normalizePhone(phone) || null : null;
}

async function importChat(
  admin: SupabaseClient,
  job: ImportRow,
  channel: WhatsAppChannel,
  chat: ImportChatRow,
  state: JobState,
  ctx: WorkCtx,
  args: { ownerId: string; ownPhone: string; timeoutMs: number }
): Promise<void> {
  const limit = chat.next_limit ?? FIRST_LIMIT;
  try {
    const phone = await resolveChatPhone(channel, chat.chat_id);
    if (!phone || phone === args.ownPhone) {
      await updateChat(admin, job.config_id, chat.chat_id, {
        status: 'skipped',
        last_error: phone ? 'own number' : 'no phone number',
      });
      state.chatsDone++;
      return;
    }

    const history = await getChatHistory({
      apiKey: channel.accessToken,
      sessionId: channel.phoneNumberId,
      chatId: chat.chat_id,
      limit,
      deep: true,
      timeoutMs: args.timeoutMs,
    });
    // Postgres refuses U+0000 and half surrogates in any text.
    const rows = (sanitizePayload(history) as OpenWAHistoryMessage[])
      .map((m) =>
        historyMessageToRow(m, {
          ownerId: args.ownerId,
          channelId: channel.id,
        })
      )
      .filter((r): r is HistoryRow => r !== null);

    let imported = 0;
    let conversationId: string | null = null;
    if (rows.length > 0) {
      const contact = await findOrCreateContact(
        job.account_id,
        args.ownerId,
        phone,
        chat.name || phone,
        { rename: false }
      ).catch((err) => {
        // Perhaps the database's fault, not this chat's: stops the tick.
        throw new ChatDbError(`contact lookup: ${errorText(err)}`);
      });
      if (!contact) throw new ChatDbError('contact not resolved');
      const conv = await findOrCreatePersonalChat(
        admin,
        job.account_id,
        contact.contact.id,
        channel
      );
      if (!conv) throw new ChatDbError('personal chat not resolved');
      conversationId = conv.conversation.id;
      for (let i = 0; i < rows.length; i += ROW_BATCH) {
        const { data, error } = await admin.rpc('import_history_rows', {
          p_conversation_id: conv.conversation.id,
          p_rows: rows.slice(i, i + ROW_BATCH),
        });
        if (error) throw new ChatDbError(`import rows: ${error.message}`);
        imported += typeof data === 'number' ? data : 0;
      }
    }

    const done = {
      status: 'done',
      messages_imported: imported,
      last_error: null,
    };
    // The media phase finds the chat's conversation here (378). Before
    // 378 the column is missing: the chat is marked done without it.
    let marked = false;
    if (conversationId && !ctx.media.off) {
      const { error: doneError } = await patchChat(
        admin,
        job.config_id,
        chat.chat_id,
        { ...done, conversation_id: conversationId }
      );
      if (doneError && !isUndefinedColumn(doneError)) {
        throw new StopTick(`chat update: ${doneError.message}`);
      }
      if (doneError) mediaColumnsMissing(ctx.media);
      marked = !doneError;
    }
    if (!marked) await updateChat(admin, job.config_id, chat.chat_id, done);
    state.chatsDone++;
    state.messagesImported += imported;
    ctx.result.chatsDone++;
    ctx.result.messagesImported += imported;
  } catch (err) {
    if (err instanceof ChatDbError) {
      const attempts = (chat.attempts ?? 0) + 1;
      const giveUp = attempts >= MAX_ATTEMPTS;
      await updateChat(admin, job.config_id, chat.chat_id, {
        ...(giveUp ? { status: 'failed' } : {}),
        attempts,
        last_error: err.message,
      });
      if (!giveUp) throw err;
      state.chatsDone++;
      return;
    }
    if (err instanceof StopTick || (await numberIsDown(err, channel)))
      throw err;
    const attempts = (chat.attempts ?? 0) + 1;
    const message = errorText(err);
    const giveUp =
      !isRetryableRead(err) || attempts >= MAX_ATTEMPTS || limit <= MIN_LIMIT;
    await updateChat(
      admin,
      job.config_id,
      chat.chat_id,
      giveUp
        ? { status: 'failed', attempts, last_error: message }
        : {
            attempts,
            next_limit: LIMIT_STEPS[limit] ?? MIN_LIMIT,
            last_error: message,
          }
    );
    if (giveUp) state.chatsDone++;
  }
}
