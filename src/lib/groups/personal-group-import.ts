/**
 * The one-time import of a personal number's WhatsApp groups (migration
 * 389): every group the person's own OpenWA number is in is filed in
 * `whatsapp_groups` on that number (388's guard stamps the owner), with
 * its chat as far back as the gateway reads, text only.
 *
 * Modelled on the personal chat import (191,
 * `lib/whatsapp/personal-history-import.ts`), and sharing its limits:
 * one `personal_group_imports` job per personal OpenWA number, worked in
 * leased ticks (`claim_personal_group_import`). The job lists the
 * phone's group chats once into `personal_group_import_groups`, then
 * takes them newest first, one at a time with a pause between them (the
 * gateway is shared with live traffic): read the group (participants
 * included) and file it through `persistGroupSnapshot`, the write Sync
 * uses, then read its history (`deep`, no cursor; 2000 → 500 → 100 on a
 * failed read) into `whatsapp_group_messages`, deduped on
 * (group_id, wa_message_id). Media come in as text placeholders.
 *
 * Group traffic never enters `messages`, and nothing here runs a
 * pipeline: imported rows start no bot, bell, push or webhook. A group an
 * admin deleted (tombstone) or a submission group is skipped, as Sync
 * skips them. The gateway is called directly with the number's own
 * credentials: the groups facade (`gatewayFor`) refuses personal numbers.
 * Logs carry the job's config id only: group and chat ids can spell out
 * phone numbers, and no message text is ever logged.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { boundStoredText } from '@/lib/text/linear';
import {
  CHANNEL_COLUMNS,
  toChannel,
  type ChannelRow,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import { isGroupId } from '@/lib/whatsapp/groups';
import {
  getChatHistory,
  listChats,
  OpenWAError,
  type OpenWAChatSummary,
  type OpenWAHistoryMessage,
} from '@/lib/whatsapp/openwa-api';
import { getGroup } from '@/lib/whatsapp/openwa-groups';
import { groupSenderOf } from '@/lib/whatsapp/openwa-webhook';
import {
  CHAT_PAGE,
  FIRST_LIMIT,
  LIMIT_STEPS,
  MAX_ATTEMPTS,
  MAX_CHAT_PAGES,
  MAX_READ_MS,
  MIN_LIMIT,
  MIN_READ_MS,
  PAUSED_RETRY_MS,
  PENDING_PAGE,
  READ_MARGIN_MS,
  ROW_BATCH,
  historyText,
  isRetryableRead,
  numberIsDown,
} from '@/lib/whatsapp/personal-history-import';
import { isLiveMember } from '@/lib/whatsapp/personal-owner';
import { sanitizePayload } from '@/lib/whatsapp/webhook-inbox';

import { groupIdsOnChannel, persistGroupSnapshot } from './server';

// ============================================================
// Mapping (pure)
// ============================================================

/** One `whatsapp_group_messages` row of an imported message. */
export interface GroupHistoryRow {
  account_id: string;
  group_id: string;
  wa_message_id: string;
  direction: 'in' | 'out';
  sender_wa_id: string | null;
  sender_name: string | null;
  /** Always 'text': a file is a placeholder with no media. */
  type: 'text';
  body: string;
  media: null;
  status: 'sent' | null;
  created_at: string;
  received_at: string;
}

/**
 * What a log line or `last_error` may say about a failure: a status or
 * code, never the gateway's message (it can name a chat id, which holds
 * a phone number).
 */
function errorCode(err: unknown): string {
  if (err instanceof StopTick) return err.message;
  if (err instanceof OpenWAError) return `openwa_${err.status}`;
  const e = err as { name?: unknown; message?: unknown; code?: unknown };
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return 'timeout';
  if (/timed? ?out/i.test(String(e?.message ?? ''))) return 'timeout';
  if (typeof e?.code === 'string' && /^\w{1,20}$/.test(e.code)) {
    return `error_${e.code}`;
  }
  return 'error';
}

/** A database error as its code only (the message can echo row data). */
function dbCode(error: { code?: string | null }): string {
  return `db_${error.code || 'unknown'}`;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * One group-history message → a `whatsapp_group_messages` row, or null
 * when there is nothing to store. The text is the personal import's
 * (`historyText`: media become "[photo]" and the like); the sender is
 * read as live group traffic reads it (`groupSenderOf`). Our own number's
 * messages go out as `sent`, as a live echo is stored.
 */
export function groupHistoryMessageToRow(
  msg: OpenWAHistoryMessage,
  ctx: { accountId: string; groupId: string }
): GroupHistoryRow | null {
  if (!msg || typeof msg.id !== 'string' || !msg.id) return null;
  if (typeof msg.timestamp !== 'number' || !Number.isFinite(msg.timestamp)) {
    return null;
  }
  const text = historyText(msg);
  if (!text) return null;
  const fromMe = msg.fromMe === true;
  const createdAt = new Date(msg.timestamp * 1000).toISOString();
  return {
    account_id: ctx.accountId,
    group_id: ctx.groupId,
    wa_message_id: msg.id,
    direction: fromMe ? 'out' : 'in',
    sender_wa_id: groupSenderOf(msg),
    sender_name:
      nonEmpty(msg.contact?.pushName) ?? nonEmpty(msg.contact?.name) ?? null,
    type: 'text',
    body: boundStoredText(text),
    media: null,
    status: fromMe ? 'sent' : null,
    created_at: createdAt,
    // Not now(): the unread count compares received_at with the reader's
    // marker, and a history row is old news, not an arrival (146).
    received_at: createdAt,
  };
}

/** A group chat of the phone's chat list. */
export function isImportableGroupChat(chat: OpenWAChatSummary): boolean {
  return (chat.isGroup || chat.kind === 'group') && isGroupId(chat.id);
}

// ============================================================
// The tick
// ============================================================

export interface PersonalGroupImportTickOptions {
  /** Wall time this tick may use. */
  budgetMs: number;
  /** Clock, for tests. */
  now?: () => number;
  /** The pause between two groups (gateway shared with live traffic). */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PersonalGroupImportTickResult {
  enqueued: number;
  /** The job worked this tick, if any. */
  configId: string | null;
  status: string | null;
  groupsDone: number;
  messagesImported: number;
}

interface ImportRow {
  config_id: string;
  account_id: string;
  user_id: string;
  status: string;
  groups_total: number | null;
  groups_done: number | null;
  messages_imported: number | null;
}

interface ImportGroupRow {
  chat_id: string;
  name: string | null;
  group_id: string | null;
  attempts: number | null;
  next_limit: number | null;
}

interface JobState {
  status: string;
  groupsTotal: number;
  groupsDone: number;
  messagesImported: number;
  lastError: string | null | undefined;
  finishedAt: string | undefined;
  /** Paused before reading its phone: the tick moves on to the next job. */
  idle?: boolean;
}

interface WorkCtx {
  now: () => number;
  deadline: number;
  sleep: (ms: number) => Promise<void>;
  pauseMs: number;
  result: PersonalGroupImportTickResult;
}

/** Stops the tick; the message is recorded on the job. */
class StopTick extends Error {}

/**
 * The database refused one group's snapshot or rows. Perhaps the
 * database's fault, so it stops the tick, but a group it keeps happening
 * to is given up on after MAX_ATTEMPTS.
 */
class GroupDbError extends StopTick {}

const JOBS = 'personal_group_imports';
const GROUPS = 'personal_group_import_groups';

/**
 * Queue a job for every linked personal OpenWA number that has none;
 * a finished job is never queued again. Returns the rows offered.
 */
async function enqueue(admin: SupabaseClient): Promise<number> {
  const { data, error } = await admin
    .from('whatsapp_config')
    .select('id, account_id, user_id')
    .eq('is_personal', true)
    .eq('provider', 'openwa')
    .eq('status', 'connected')
    .not('connected_at', 'is', null);
  if (error) throw new StopTick(`enqueue: ${dbCode(error)}`);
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
    .from(JOBS)
    .upsert(rows, { onConflict: 'config_id', ignoreDuplicates: true });
  if (insertError) throw new StopTick(`enqueue: ${dbCode(insertError)}`);
  return rows.length;
}

/**
 * One tick of the import: enqueue new personal numbers, claim one job,
 * and work it until `budgetMs` is spent. Never throws; a failure is
 * logged and recorded on the job's `last_error`, and the lease is
 * always released (held PAUSED_RETRY_MS after a pause or an error, so
 * the next job in line gets the following ticks).
 */
export async function runPersonalGroupImportTick(
  admin: SupabaseClient,
  opts: PersonalGroupImportTickOptions
): Promise<PersonalGroupImportTickResult> {
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const pauseMs = opts.pauseMs ?? 1_000;
  const deadline = now() + opts.budgetMs;
  const result: PersonalGroupImportTickResult = {
    enqueued: 0,
    configId: null,
    status: null,
    groupsDone: 0,
    messagesImported: 0,
  };

  try {
    result.enqueued = await enqueue(admin);
  } catch (err) {
    // A failed enqueue still lets an existing job progress.
    console.error('[group-import] enqueue failed:', errorCode(err));
  }

  // A job that pauses before reading its phone (the number is down, or
  // its holder left) used none of the slice, so the next job in line
  // gets the rest of it. Otherwise each number that is down takes a
  // whole tick every PAUSED_RETRY_MS: with three down, the queue ran at
  // two fifths of its speed (2026-12-04). A paused job is leased, so the
  // claim never returns it twice in one tick.
  for (;;) {
    let job: ImportRow;
    try {
      const { data, error } = await admin.rpc('claim_personal_group_import', {
        p_lease_seconds: Math.ceil(opts.budgetMs / 1000) + 30,
      });
      if (error) throw new StopTick(`claim: ${dbCode(error)}`);
      const claimed = (Array.isArray(data) ? data[0] : data) as
        ImportRow | null | undefined;
      if (!claimed) return result;
      job = claimed;
    } catch (err) {
      console.error('[group-import] claim failed:', errorCode(err));
      return result;
    }

    result.configId = job.config_id;
    const state: JobState = {
      status: job.status,
      groupsTotal: job.groups_total ?? 0,
      groupsDone: job.groups_done ?? 0,
      messagesImported: job.messages_imported ?? 0,
      lastError: undefined,
      finishedAt: undefined,
    };

    try {
      await work(admin, job, state, { now, deadline, sleep, pauseMs, result });
    } catch (err) {
      state.lastError = errorCode(err);
      console.error(
        '[group-import] job',
        job.config_id,
        'stopped:',
        state.lastError
      );
    }

    const patch: Record<string, unknown> = {
      status: state.status,
      groups_total: state.groupsTotal,
      groups_done: state.groupsDone,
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
      .from(JOBS)
      .update(patch)
      .eq('config_id', job.config_id);
    if (releaseError) {
      console.error(
        '[group-import] release failed:',
        job.config_id,
        releaseError.message
      );
    }

    result.status = state.status;
    if (!state.idle || deadline - now() < MIN_READ_MS) return result;
  }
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
  if (error) throw new StopTick(`config: ${dbCode(error)}`);
  // Deleted between claim and now: the cascade takes the job with it.
  if (!row) return;
  const channel = toChannel(row as unknown as ChannelRow);
  if (
    !channel.isPersonal ||
    channel.provider !== 'openwa' ||
    channel.status !== 'connected'
  ) {
    state.status = 'paused';
    state.idle = true;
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
    throw new StopTick(`owner: ${errorCode(err)}`);
  }
  if (!ownerLive) {
    state.status = 'paused';
    state.idle = true;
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

  // Submission groups have their own screens; Sync skips them too.
  let submissions: Set<string>;
  try {
    submissions = await groupIdsOnChannel(
      admin,
      'submission_groups',
      job.account_id,
      channel.id
    );
  } catch (err) {
    throw new StopTick(`submission groups: ${errorCode(err)}`);
  }

  let first = true;
  for (;;) {
    const { data: pending, error: pendingError } = await admin
      .from(GROUPS)
      .select('chat_id, name, group_id, attempts, next_limit')
      .eq('config_id', job.config_id)
      .eq('status', 'pending')
      .order('chat_ts', { ascending: false, nullsFirst: false })
      .limit(PENDING_PAGE);
    if (pendingError) throw new StopTick(`groups: ${dbCode(pendingError)}`);
    const groups = (pending ?? []) as ImportGroupRow[];
    if (groups.length === 0) break;
    for (const group of groups) {
      if (ctx.deadline - ctx.now() < MIN_READ_MS) return;
      if (!first && ctx.pauseMs > 0) await ctx.sleep(ctx.pauseMs);
      first = false;
      const left = ctx.deadline - ctx.now();
      if (left < MIN_READ_MS) return;
      const timeoutMs = Math.min(left - READ_MARGIN_MS, MAX_READ_MS);
      await importGroup(admin, job, channel, group, state, ctx, {
        submissions,
        timeoutMs,
      });
    }
  }

  state.status = 'done';
  state.lastError = null;
  state.finishedAt = new Date(ctx.now()).toISOString();
}

/** Page the phone's group chats into `personal_group_import_groups`. */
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
      throw new StopTick(`list chats: ${errorCode(err)}`);
    }
    const rows = chats.filter(isImportableGroupChat).map((c) => ({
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
        .from(GROUPS)
        .upsert(sanitizePayload(rows) as typeof rows, {
          onConflict: 'config_id,chat_id',
          ignoreDuplicates: true,
        });
      if (error) throw new StopTick(`save groups: ${dbCode(error)}`);
    }
    total += rows.length;
    if (chats.length < CHAT_PAGE) break;
  }
  state.groupsTotal = total;
}

async function updateGroup(
  admin: SupabaseClient,
  configId: string,
  chatId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const { error } = await admin
    .from(GROUPS)
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('config_id', configId)
    .eq('chat_id', chatId);
  if (error) throw new StopTick(`group update: ${dbCode(error)}`);
}

/**
 * File the group (once: a retry keeps the row it was filed as) and
 * return its `whatsapp_groups` id, or null when it is not to be
 * imported (an admin deleted it).
 */
async function fileGroup(
  admin: SupabaseClient,
  job: ImportRow,
  channel: WhatsAppChannel,
  group: ImportGroupRow,
  timeoutMs: number
): Promise<string | null> {
  if (group.group_id) return group.group_id;
  const snapshot = await getGroup(
    {
      sessionId: channel.phoneNumberId,
      apiKey: channel.accessToken,
      timeoutMs,
    },
    group.chat_id
  );
  if (!snapshot.name && group.name) snapshot.name = group.name;
  let saved;
  try {
    saved = await persistGroupSnapshot(admin, channel, snapshot);
  } catch (err) {
    throw new GroupDbError(`file group: ${errorCode(err)}`);
  }
  if (!saved) return null;
  await updateGroup(admin, job.config_id, group.chat_id, {
    group_id: saved.id,
  });
  return saved.id;
}

async function importGroup(
  admin: SupabaseClient,
  job: ImportRow,
  channel: WhatsAppChannel,
  group: ImportGroupRow,
  state: JobState,
  ctx: WorkCtx,
  args: { submissions: Set<string>; timeoutMs: number }
): Promise<void> {
  const limit = group.next_limit ?? FIRST_LIMIT;
  try {
    if (args.submissions.has(group.chat_id)) {
      await updateGroup(admin, job.config_id, group.chat_id, {
        status: 'skipped',
        last_error: 'submission group',
      });
      state.groupsDone++;
      return;
    }
    const groupId = await fileGroup(admin, job, channel, group, args.timeoutMs);
    if (!groupId) {
      await updateGroup(admin, job.config_id, group.chat_id, {
        status: 'skipped',
        last_error: 'deleted by an admin',
      });
      state.groupsDone++;
      return;
    }

    // The snapshot read spent part of the time: read with what is left.
    const left = ctx.deadline - ctx.now() - READ_MARGIN_MS;
    const history = await getChatHistory({
      apiKey: channel.accessToken,
      sessionId: channel.phoneNumberId,
      chatId: group.chat_id,
      limit,
      deep: true,
      timeoutMs: Math.max(Math.min(args.timeoutMs, left), 1_000),
    });
    // Postgres refuses U+0000 and half surrogates in any text.
    const rows = (sanitizePayload(history) as OpenWAHistoryMessage[])
      .map((m) =>
        groupHistoryMessageToRow(m, { accountId: job.account_id, groupId })
      )
      .filter((r): r is GroupHistoryRow => r !== null);

    let imported = 0;
    for (let i = 0; i < rows.length; i += ROW_BATCH) {
      const { data, error } = await admin
        .from('whatsapp_group_messages')
        .upsert(rows.slice(i, i + ROW_BATCH), {
          onConflict: 'group_id,wa_message_id',
          ignoreDuplicates: true,
        })
        .select('id');
      if (error) throw new GroupDbError(`import rows: ${dbCode(error)}`);
      imported += (data ?? []).length;
    }

    await updateGroup(admin, job.config_id, group.chat_id, {
      status: 'done',
      group_id: groupId,
      messages_imported: imported,
      last_error: null,
    });
    state.groupsDone++;
    state.messagesImported += imported;
    ctx.result.groupsDone++;
    ctx.result.messagesImported += imported;
  } catch (err) {
    if (err instanceof GroupDbError) {
      const attempts = (group.attempts ?? 0) + 1;
      const giveUp = attempts >= MAX_ATTEMPTS;
      await updateGroup(admin, job.config_id, group.chat_id, {
        ...(giveUp ? { status: 'failed' } : {}),
        attempts,
        last_error: errorCode(err),
      });
      if (!giveUp) throw err;
      state.groupsDone++;
      return;
    }
    if (err instanceof StopTick || (await numberIsDown(err, channel)))
      throw err;
    const attempts = (group.attempts ?? 0) + 1;
    const message = errorCode(err);
    const giveUp =
      !isRetryableRead(err) || attempts >= MAX_ATTEMPTS || limit <= MIN_LIMIT;
    await updateGroup(
      admin,
      job.config_id,
      group.chat_id,
      giveUp
        ? { status: 'failed', attempts, last_error: message }
        : {
            attempts,
            next_limit: LIMIT_STEPS[limit] ?? MIN_LIMIT,
            last_error: message,
          }
    );
    if (giveUp) state.groupsDone++;
  }
}
