/**
 * One-off repair: a durable copy of every group file still stored on the
 * gateway's own link (`scripts/repair-group-media.ts` is the CLI).
 *
 * Whapi deletes a file about 30 days after it arrived, and group rows stored
 * before the live copy was fixed still point at Whapi. Each such row gets the
 * same copy a new file gets: WhatsApp group rows through
 * `copyGroupMessageMedia` (which re-reads the row and writes with a
 * compare-and-set), submission group rows through `resolveInboundMediaUrl`
 * and the `sg_set_inbound_media_link` RPC of migration 378, because those
 * tables are written by `sg_*` RPCs only, even by the service role.
 *
 * The dry run reads and counts; it never loads a channel, downloads or
 * writes. Logs carry row ids, table names, kinds and outcomes only: never a
 * link, a token, a number or message text.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  CHANNEL_COLUMNS,
  toChannel,
  type ChannelRow,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import type { resolveInboundMediaUrl } from '@/lib/whatsapp/inbound-pipeline';

import type { copyGroupMessageMedia } from './inbound-media';
import { chatMediaPathOf } from './outbound-media';

export const BACKFILL_KINDS = [
  'image',
  'sticker',
  'video',
  'audio',
  'document',
] as const;

export const GROUP_TABLE = 'whatsapp_group_messages';
export const SUBMISSION_TABLE = 'submission_group_messages';
export type BackfillTable = typeof GROUP_TABLE | typeof SUBMISSION_TABLE;

export type BackfillOutcome =
  'copied' | 'link-dead' | 'opted-out' | 'changed-meanwhile' | 'failed';

export const MISSING_RPC_MESSAGE = 'apply migration 378 first';

export interface BackfillOptions {
  /** False: count and list only. */
  apply: boolean;
  /** Pause between two downloads. */
  paceMs: number;
  /** Rows handled at most, across both tables; null for all. */
  limit: number | null;
  only: 'groups' | 'submission-groups' | null;
}

export interface BackfillDeps {
  admin: SupabaseClient;
  /** One `whatsapp_config` row as a channel; null when it is gone. */
  loadChannel: (configId: string) => Promise<WhatsAppChannel | null>;
  copyGroupMessageMedia: typeof copyGroupMessageMedia;
  resolveInboundMediaUrl: typeof resolveInboundMediaUrl;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

export interface BackfillSummary {
  /** Table → kind → candidate rows (before `limit`). */
  candidates: Record<BackfillTable, Record<string, number>>;
  outcomes: Record<BackfillOutcome, number>;
  /** Why the submission group phase stopped early, or null. */
  stopped: string | null;
}

export type ParsedArgs =
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | { kind: 'run'; options: BackfillOptions };

export const DEFAULT_PACE_MS = 500;

/** `--apply`, `--pace-ms N`, `--limit N`, `--only groups|submission-groups`. */
export function parseBackfillArgs(argv: readonly string[]): ParsedArgs {
  const options: BackfillOptions = {
    apply: false,
    paceMs: DEFAULT_PACE_MS,
    limit: null,
    only: null,
  };
  const args = [...argv];
  while (args.length) {
    const arg = args.shift() as string;
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--apply') {
      options.apply = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    const inline = eq < 0 ? undefined : arg.slice(eq + 1);
    if (flag !== '--pace-ms' && flag !== '--limit' && flag !== '--only') {
      return { kind: 'error', message: `unknown argument: ${arg}` };
    }
    const value = inline ?? args.shift();
    if (value === undefined) {
      return { kind: 'error', message: `${flag} needs a value` };
    }
    if (flag === '--only') {
      if (value !== 'groups' && value !== 'submission-groups') {
        return {
          kind: 'error',
          message: '--only takes groups or submission-groups',
        };
      }
      options.only = value;
      continue;
    }
    const n = /^\d+$/.test(value) ? Number(value) : NaN;
    if (flag === '--pace-ms') {
      if (!Number.isSafeInteger(n)) {
        return { kind: 'error', message: '--pace-ms takes a whole number' };
      }
      options.paceMs = n;
    } else {
      if (!Number.isSafeInteger(n) || n < 1) {
        return { kind: 'error', message: '--limit takes a number above 0' };
      }
      options.limit = n;
    }
  }
  return { kind: 'run', options };
}

/** Whether a link names an object of this account in our own bucket. */
export function isOwnLink(link: string, accountId: string): boolean {
  return chatMediaPathOf(link)?.startsWith(`account-${accountId}/`) ?? false;
}

interface MessageRow {
  id: string | number;
  account_id: string;
  group_id: string;
  wa_message_id: string | null;
  direction: string;
  type: string;
  body: string | null;
  media: Record<string, unknown> | null;
  created_at: string;
  wa_timestamp?: string | null;
}

interface GroupRow {
  id: string;
  account_id: string;
  channel_id: string | null;
  wa_group_id: string | null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** A file whose link is present and not yet ours. */
export function isBackfillCandidate(row: {
  account_id: string;
  type: string;
  media: unknown;
}): boolean {
  if (!(BACKFILL_KINDS as readonly string[]).includes(row.type)) return false;
  if (!row.media || typeof row.media !== 'object') return false;
  const link = text((row.media as Record<string, unknown>).link);
  return link !== null && !isOwnLink(link, row.account_id);
}

/** The code or class of an error only: a message can quote a value. */
function errorCode(error: unknown): string {
  const e = error as { code?: unknown; name?: unknown } | null;
  return text(e?.code) ?? text(e?.name) ?? 'unknown-error';
}

const PAGE = 1000;
const CHUNK = 100;

async function readCandidates(
  admin: SupabaseClient,
  table: BackfillTable
): Promise<MessageRow[]> {
  const columns =
    table === GROUP_TABLE
      ? 'id, account_id, group_id, wa_message_id, direction, type, body, media, created_at'
      : 'id, account_id, group_id, wa_message_id, direction, type, body, media, created_at, wa_timestamp';
  const out: MessageRow[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = admin
      .from(table)
      .select(columns)
      .in('type', [...BACKFILL_KINDS]);
    // A submission group's own sends are our uploads already.
    if (table === SUBMISSION_TABLE) query = query.eq('direction', 'in');
    const { data, error } = await query
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`${table} read failed: ${errorCode(error)}`);
    const rows = (data ?? []) as unknown as MessageRow[];
    out.push(...rows.filter(isBackfillCandidate));
    if (rows.length < PAGE) return out;
  }
}

async function readGroups(
  admin: SupabaseClient,
  table: BackfillTable,
  ids: string[]
): Promise<Map<string, GroupRow>> {
  const groupTable =
    table === GROUP_TABLE ? 'whatsapp_groups' : 'submission_groups';
  const groups = new Map<string, GroupRow>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await admin
      .from(groupTable)
      .select('id, account_id, channel_id, wa_group_id')
      .in('id', ids.slice(i, i + CHUNK));
    if (error) {
      throw new Error(`${groupTable} read failed: ${errorCode(error)}`);
    }
    for (const g of (data ?? []) as GroupRow[]) groups.set(g.id, g);
  }
  return groups;
}

/** 039's opt-out; an OpenWA number is always copied (no viewable link). */
function optedOut(channel: WhatsAppChannel): boolean {
  return channel.provider !== 'openwa' && !channel.mirrorInboundMedia;
}

type RowResult =
  { outcome: BackfillOutcome; reason?: string } | { outcome: 'stop' };

interface RowContext {
  deps: BackfillDeps;
  group: GroupRow | undefined;
  /** Waits out the pace before a download. */
  pace: () => Promise<void>;
}

/** The row's channel, or why it cannot be copied. */
async function channelFor(
  ctx: RowContext,
  row: MessageRow
): Promise<WhatsAppChannel | RowResult> {
  if (!ctx.group?.channel_id) return { outcome: 'failed', reason: 'no-number' };
  if (!row.wa_message_id) {
    return { outcome: 'failed', reason: 'no-gateway-id' };
  }
  const channel = await ctx.deps.loadChannel(ctx.group.channel_id);
  if (!channel) return { outcome: 'failed', reason: 'no-number' };
  // The copy lands under the channel's account folder: never another's.
  if (
    channel.accountId !== row.account_id ||
    ctx.group.account_id !== row.account_id
  ) {
    return { outcome: 'failed', reason: 'account-mismatch' };
  }
  if (optedOut(channel)) return { outcome: 'opted-out' };
  return channel;
}

async function backfillGroupRow(
  ctx: RowContext,
  row: MessageRow
): Promise<RowResult> {
  const channel = await channelFor(ctx, row);
  if ('outcome' in channel) return channel;
  const before = row.media as Record<string, unknown>;
  await ctx.pace();
  await ctx.deps.copyGroupMessageMedia(ctx.deps.admin, () => channel, {
    id: row.wa_message_id as string,
    waGroupId: ctx.group?.wa_group_id ?? '',
    fromMe: row.direction === 'out',
    senderWaId: null,
    senderName: null,
    type: row.type,
    body: row.body,
    media: before,
    sentAt: row.created_at,
  });

  // copyGroupMessageMedia reports nothing: the row says what happened.
  const after = await ctx.deps.admin
    .from(GROUP_TABLE)
    .select('media')
    .eq('id', row.id)
    .maybeSingle();
  if (after.error) return { outcome: 'failed', reason: errorCode(after.error) };
  const media = (after.data as { media: Record<string, unknown> | null } | null)
    ?.media;
  const link = text(media?.link);
  if (link && isOwnLink(link, row.account_id)) return { outcome: 'copied' };
  if (
    !media ||
    link !== text(before.link) ||
    text(media.id) !== text(before.id)
  ) {
    return { outcome: 'changed-meanwhile' };
  }
  // Unchanged: the gateway no longer hands the file over.
  return { outcome: 'link-dead' };
}

async function backfillSubmissionRow(
  ctx: RowContext,
  row: MessageRow
): Promise<RowResult> {
  const channel = await channelFor(ctx, row);
  if ('outcome' in channel) return channel;
  const media = row.media as Record<string, unknown>;
  const link = text(media.link) as string;
  const sentAt = Date.parse(row.wa_timestamp ?? row.created_at);
  const size = media.file_size;
  await ctx.pace();
  const url = await ctx.deps.resolveInboundMediaUrl(
    {
      id: row.wa_message_id as string,
      timestamp: String(Math.floor(sentAt / 1000)),
      media: {
        id: text(media.id),
        link,
        mimeType: text(media.mime_type),
        filename: text(media.filename),
        fileSize: typeof size === 'number' ? size : null,
      },
    },
    channel,
    { accountId: row.account_id }
  );
  // A failed mirror answers with Whapi's own link: only ours is a copy.
  if (!url || !isOwnLink(url, row.account_id)) return { outcome: 'link-dead' };

  const { data, error } = await ctx.deps.admin.rpc(
    'sg_set_inbound_media_link',
    {
      p_message_id: row.id,
      p_account_id: row.account_id,
      p_expected_link: link,
      p_link: url,
    }
  );
  if (error) {
    const code = errorCode(error);
    if (code === 'PGRST202' || code === '42883') return { outcome: 'stop' };
    return { outcome: 'failed', reason: code };
  }
  return data === true
    ? { outcome: 'copied' }
    : { outcome: 'changed-meanwhile' };
}

function emptySummary(): BackfillSummary {
  return {
    candidates: { [GROUP_TABLE]: {}, [SUBMISSION_TABLE]: {} },
    outcomes: {
      copied: 0,
      'link-dead': 0,
      'opted-out': 0,
      'changed-meanwhile': 0,
      failed: 0,
    },
    stopped: null,
  };
}

export async function runGroupMediaBackfill(
  deps: BackfillDeps,
  options: BackfillOptions
): Promise<BackfillSummary> {
  const summary = emptySummary();
  const tables: BackfillTable[] =
    options.only === 'groups'
      ? [GROUP_TABLE]
      : options.only === 'submission-groups'
        ? [SUBMISSION_TABLE]
        : [GROUP_TABLE, SUBMISSION_TABLE];
  let budget = options.limit ?? Infinity;
  let downloads = 0;
  const pace = async () => {
    if (downloads++ > 0 && options.paceMs > 0) {
      await deps.sleep(options.paceMs);
    }
  };

  for (const table of tables) {
    const rows = await readCandidates(deps.admin, table);
    const counts = summary.candidates[table];
    for (const r of rows) counts[r.type] = (counts[r.type] ?? 0) + 1;
    const handled = rows.slice(0, budget);
    budget -= handled.length;

    if (!options.apply) {
      for (const r of handled) deps.log(`${r.id} ${table} ${r.type} candidate`);
      continue;
    }

    const groups = await readGroups(deps.admin, table, [
      ...new Set(handled.map((r) => r.group_id)),
    ]);
    for (const row of handled) {
      const ctx = { deps, group: groups.get(row.group_id), pace };
      let result: RowResult;
      try {
        result =
          table === GROUP_TABLE
            ? await backfillGroupRow(ctx, row)
            : await backfillSubmissionRow(ctx, row);
      } catch (error) {
        result = { outcome: 'failed', reason: errorCode(error) };
      }
      if (result.outcome === 'stop') {
        summary.stopped = MISSING_RPC_MESSAGE;
        deps.log(`${row.id} ${table} stopped: ${MISSING_RPC_MESSAGE}`);
        break;
      }
      summary.outcomes[result.outcome]++;
      const reason = 'reason' in result && result.reason;
      deps.log(
        `${row.id} ${table} ${result.outcome}${reason ? ` (${reason})` : ''}`
      );
    }
  }
  return summary;
}

/** One channel per config id, loaded and decrypted once. */
export function cachedChannelLoader(
  admin: SupabaseClient
): (configId: string) => Promise<WhatsAppChannel | null> {
  const cache = new Map<string, Promise<WhatsAppChannel | null>>();
  return (configId) => {
    let channel = cache.get(configId);
    if (!channel) {
      channel = (async () => {
        const { data, error } = await admin
          .from('whatsapp_config')
          .select(CHANNEL_COLUMNS)
          .eq('id', configId)
          .maybeSingle();
        if (error) throw error;
        return data ? toChannel(data as unknown as ChannelRow) : null;
      })();
      cache.set(configId, channel);
    }
    return channel;
  };
}
