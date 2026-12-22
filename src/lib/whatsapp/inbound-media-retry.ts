/**
 * A second try for an inbound attachment that arrived without its file.
 *
 * Arrival asks the gateway for the file once. When that fails, the
 * message is still stored, with its kind and no `media_url`, and the
 * inbox shows a bubble with no file. Nothing asked again, so the bubble
 * stayed that way even when the gateway had the file later (2026-12-07:
 * two forwarded PDFs the gateway did not hold at arrival, nor a quarter
 * of an hour after, and did hold half an hour after).
 *
 * This asks again. For each customer message of the last day that is
 * still without its file, the gateway is asked for the message as it
 * holds it now (`fetchInboundMessage`). If a file is there, it is stored
 * exactly as arrival would have (`resolveInboundMediaUrl`), the row gets
 * it, and it is filed in the customer's documents
 * (`fileInboundAttachment`). The row is written compare-and-set on
 * `media_url IS NULL`, so one filled meanwhile is left alone and nothing
 * is filed twice.
 *
 * Whapi only: it is the one gateway that can be asked for a message
 * again. A file WhatsApp never hands to the gateway stays missing
 * whatever is asked; for those the bubble tells staff to ask the
 * customer to send the file again.
 *
 * Tries are spaced by the message's age (`retryGapMs`): every pass in
 * its first hour, every half hour until it is six hours old, every two
 * hours until it is a day old, and never after that
 * (`scripts/repair-whapi-media.ts` is the by-hand tool for older ones).
 * That is 30 tries for a file that never comes. When each
 * row was last tried is kept in this process's memory only: after a
 * restart a row is tried once more than its spacing says, which costs
 * one gateway read.
 *
 * A pass reads every such row of the day (a page at a time, up to
 * `RETRY_SCAN`) and tries at most `RETRY_BATCH` of the due ones, the one
 * tried longest ago first, so a row waits its turn and is not passed
 * over.
 *
 * Message ids spell out phone numbers: logs and results carry our row
 * ids only.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { missingColumn } from '@/lib/ai/config';
import { logText } from '@/lib/log-text';

import { loadChannels, type WhatsAppChannel } from './channels';
import type { NormalizedMedia } from './inbound';
import {
  fileInboundAttachment,
  resolveInboundMediaUrl,
} from './inbound-pipeline';
import { fetchInboundMessage, getMediaUrl } from './provider';

/** A message younger than this is left to arrival, which may still be at work. */
export const RETRY_FIRST_AFTER_MS = 60_000;
/** A message older than this is not tried again. */
export const RETRY_GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
/** Rows read per request: well under the API's row cap (1000). */
export const RETRY_PAGE = 200;
/**
 * The most rows one pass reads, newest first. A day of messages without
 * a file is a handful; past this many something is wrong at the gateway,
 * and the newest are the ones most likely to get their file.
 */
export const RETRY_SCAN = 2000;
/** Rows tried in one pass. */
export const RETRY_BATCH = 25;
/** No new row is started this long after a pass began. */
export const RETRY_BUDGET_MS = 45_000;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The least time between two tries of one row, by the message's age; 0
 * is every pass. The first hour is tried on every pass because that is
 * when 2026-12-07's files turned up (between a quarter and half an hour
 * after their messages). The wider gaps after it are for a file that
 * takes hours; why a gateway gets a file late is not known to us.
 */
export function retryGapMs(ageMs: number): number {
  if (ageMs < HOUR_MS) return 0;
  if (ageMs < 6 * HOUR_MS) return 30 * MINUTE_MS;
  return 2 * HOUR_MS;
}

/**
 * Whether a row is tried in this pass: old enough, young enough, and not
 * tried more recently than its age allows. `lastTriedMs` is undefined
 * for a row this process has not tried yet.
 */
export function isRetryDue(
  createdAtMs: number,
  nowMs: number,
  lastTriedMs: number | undefined
): boolean {
  const ageMs = nowMs - createdAtMs;
  // Written this way round so an unreadable time (NaN) is never due.
  if (!(ageMs >= RETRY_FIRST_AFTER_MS && ageMs <= RETRY_GIVE_UP_AFTER_MS)) {
    return false;
  }
  if (lastTriedMs === undefined) return true;
  return nowMs - lastTriedMs >= retryGapMs(ageMs);
}

/** The `content_type`s whose bubble needs a file. */
const MEDIA_CONTENT_TYPES = ['image', 'video', 'audio', 'document'] as const;

/** A stored message that should have a file and has none. */
export interface MissingMediaRow {
  id: string;
  conversation_id: string;
  channel_id: string | null;
  message_id: string | null;
  media_type: string | null;
  created_at: string;
  /** When it came, for one that came long after it was written (471). */
  received_late_at: string | null;
}

const COLUMNS_BEFORE_471 =
  'id, conversation_id, channel_id, message_id, media_type, created_at';
/** Never `content_text`: an attachment's text is its caption, which this has no use for. */
export const MISSING_MEDIA_COLUMNS = `${COLUMNS_BEFORE_471}, received_late_at`;

export type RetryOutcome =
  /** The row has its file now. */
  | 'stored'
  /** Dry run: the gateway has the file now. */
  | 'available'
  /** The gateway still has no file for it. */
  | 'no_file'
  /** The gateway no longer has the message, or what it has is no attachment. */
  | 'gone'
  /** The number it came in on is no longer connected, or cannot be asked. */
  | 'no_channel'
  /** The row got a file from somewhere else meanwhile. */
  | 'filled'
  /** The gateway or the database failed; the next pass tries again. */
  | 'failed';

export interface RetryResult {
  rowId: string;
  outcome: RetryOutcome;
  /** Bytes, when the gateway said. */
  fileSize?: number | null;
  /**
   * The file's own name, when the gateway gave one. The customer chose
   * it: the by-hand tool shows it for the one customer asked about, and
   * it is never logged.
   */
  fileName?: string | null;
  /** Why not, in the gateway's own words (bounded). Never a link or a token. */
  reason?: string;
}

export interface RetrySummary {
  /** Rows still missing a file, of any age within the day. */
  found: number;
  /** Of those, the rows asked about in this pass. */
  tried: number;
  stored: number;
  results: RetryResult[];
}

export interface MissingMediaRead {
  rows: MissingMediaRow[];
  /** False when the read stopped at `RETRY_SCAN` with more rows behind it. */
  complete: boolean;
}

/**
 * Customer messages on Whapi that should have a file, have none, and are
 * old enough to try again and young enough to be worth it: the age runs
 * from when a message came (471). All of them, read a page at a time,
 * newest first; past `RETRY_SCAN` the read stops and says so. Served by
 * `idx_messages_created_at` (058) and `messages_received_late` (471): a
 * range over one day of rows.
 *
 * Messages of one album carry the same second, so the order ends on the
 * id: without it a page boundary could pass a row over. A row can still
 * move between two pages while they are read (a message that arrives
 * late with an old time), so each row is kept once.
 */
export async function findMissingInboundMedia(
  db: SupabaseClient,
  nowMs: number = Date.now()
): Promise<MissingMediaRead> {
  const rows = new Map<string, MissingMediaRow>();
  const since = new Date(nowMs - RETRY_GIVE_UP_AFTER_MS).toISOString();
  const read = (from: number, late: boolean) => {
    const missing = db
      .from('messages')
      .select(late ? MISSING_MEDIA_COLUMNS : COLUMNS_BEFORE_471)
      .eq('sender_type', 'customer')
      .eq('provider', 'whapi')
      .in('content_type', [...MEDIA_CONTENT_TYPES])
      .is('media_url', null);
    return (
      late
        ? missing.or(`created_at.gte.${since},received_late_at.gte.${since}`)
        : missing.gte('created_at', since)
    )
      .lte('created_at', new Date(nowMs - RETRY_FIRST_AFTER_MS).toISOString())
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, from + RETRY_PAGE - 1);
  };
  for (let from = 0; from < RETRY_SCAN; from += RETRY_PAGE) {
    let { data, error } = await read(from, true);
    if (missingColumn(error, ['received_late_at'])) {
      ({ data, error } = await read(from, false));
    }
    if (error) throw new Error(`messages: ${error.message}`);
    const page = (data ?? []) as unknown as MissingMediaRow[];
    for (const row of page) rows.set(row.id, row);
    if (page.length < RETRY_PAGE) {
      return { rows: [...rows.values()], complete: true };
    }
  }
  return { rows: [...rows.values()], complete: false };
}

function reasonOf(error: unknown): string {
  return logText(error instanceof Error ? error.message : String(error), 120);
}

type ConversationRef = { id: string; account_id: string; contact_id: string };

/**
 * Ask the gateway again for each row's file and, unless `dryRun`, store
 * what it has now. Rows are worked one at a time, in the order given; a
 * row not reached before `deadline` is simply not in the results.
 */
export async function retryInboundMedia(
  db: SupabaseClient,
  rows: readonly MissingMediaRow[],
  opts: { dryRun?: boolean; deadline?: number } = {}
): Promise<RetryResult[]> {
  if (rows.length === 0) return [];

  const { data: found, error } = await db
    .from('conversations')
    .select('id, account_id, contact_id')
    .in('id', [...new Set(rows.map((row) => row.conversation_id))]);
  if (error) throw new Error(`conversations: ${error.message}`);
  const conversations = new Map(
    ((found ?? []) as ConversationRef[]).map((c) => [c.id, c])
  );

  // Each workspace's numbers, read (and decrypted) once.
  const channels = new Map<string, WhatsAppChannel>();
  for (const accountId of new Set(
    [...conversations.values()].map((c) => c.account_id)
  )) {
    for (const channel of await loadChannels(db, accountId)) {
      channels.set(channel.id, channel);
    }
  }

  const results: RetryResult[] = [];
  for (const row of rows) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) break;
    const conversation = conversations.get(row.conversation_id);
    const channel = row.channel_id ? channels.get(row.channel_id) : undefined;
    if (
      !conversation ||
      !channel ||
      channel.accountId !== conversation.account_id
    ) {
      results.push({ rowId: row.id, outcome: 'no_channel' });
      continue;
    }
    try {
      results.push(
        await retryOne(db, row, conversation, channel, opts.dryRun === true)
      );
    } catch (err) {
      results.push({ rowId: row.id, outcome: 'failed', reason: reasonOf(err) });
    }
  }
  return results;
}

async function retryOne(
  db: SupabaseClient,
  row: MissingMediaRow,
  conversation: ConversationRef,
  channel: WhatsAppChannel,
  dryRun: boolean
): Promise<RetryResult> {
  if (!row.message_id) return { rowId: row.id, outcome: 'gone' };

  const message = await fetchInboundMessage({
    channel,
    messageId: row.message_id,
  });
  // The answer must be this very message, from the customer: a file is
  // only ever attached to the row it was sent as.
  if (
    !message ||
    message.id !== row.message_id ||
    message.fromMe ||
    !message.media
  ) {
    return { rowId: row.id, outcome: 'gone' };
  }

  // Is a file there now? A link on the message is one. A media id alone
  // is asked for here first, so a refusal is this row's outcome and not
  // an error line in the log on every pass.
  const media: NormalizedMedia = message.media;
  const fileName = media.filename ?? null;
  let fileSize = media.fileSize ?? null;
  let learnedType: string | null = null;
  if (!media.link) {
    if (!media.id) return { rowId: row.id, outcome: 'no_file', fileName };
    try {
      const info = await getMediaUrl({ channel, mediaId: media.id });
      fileSize = fileSize ?? info.fileSize;
      learnedType = info.mimeType;
    } catch (err) {
      return {
        rowId: row.id,
        outcome: 'no_file',
        fileSize,
        fileName,
        reason: reasonOf(err),
      };
    }
  }
  if (dryRun) {
    return { rowId: row.id, outcome: 'available', fileSize, fileName };
  }

  // Stored as arrival stores it: our own copy when the number keeps
  // copies, else the gateway's link or our proxy.
  const mediaUrl = await resolveInboundMediaUrl(
    { id: message.id, media, timestamp: message.timestamp },
    channel,
    channel.mirrorInboundMedia ? { accountId: channel.accountId } : null
  );
  if (!mediaUrl) {
    return {
      rowId: row.id,
      outcome: 'failed',
      fileSize,
      fileName,
      reason: 'the file could not be stored',
    };
  }

  // Only while the row still has no file.
  const mediaType = row.media_type ?? media.mimeType ?? learnedType;
  const { data: updated, error } = await db
    .from('messages')
    .update(
      row.media_type || !mediaType
        ? { media_url: mediaUrl }
        : { media_url: mediaUrl, media_type: mediaType }
    )
    .eq('id', row.id)
    .is('media_url', null)
    .select('id');
  if (error) throw new Error(`messages update: ${error.message}`);
  if (!updated || updated.length === 0) {
    // The row has a file from elsewhere (another pass or the by-hand
    // tool, which store the same file under the same path), or the row
    // is gone. A copy made for a row that was deleted in these seconds
    // (its customer erased) is left in the bucket with nothing pointing
    // at it. It is not removed here: telling it from a copy another row
    // uses takes the erasure's own check of every table
    // (`privacy_erase_objects_pending`).
    return { rowId: row.id, outcome: 'filled', fileSize, fileName };
  }

  // Filed as arrival files it. The row has its file either way.
  try {
    const later = await fileInboundAttachment({
      channel,
      accountId: channel.accountId,
      contactId: conversation.contact_id,
      conversationId: conversation.id,
      messageRowId: row.id,
      message,
      mediaUrl,
      mediaType,
      receivedAt: row.created_at,
    });
    if (later) await later();
  } catch (err) {
    console.error(
      `[inbound-media-retry] ${row.id} has its file but was not filed:`,
      reasonOf(err)
    );
  }
  return { rowId: row.id, outcome: 'stored', fileSize, fileName };
}

/** What the by-hand tool says for each outcome. */
const OUTCOME_WORDS: Record<RetryOutcome, string> = {
  stored: 'stored, and filed if it is a document or photo',
  available: 'Whapi has the file now; --apply would store it',
  no_file: 'Whapi still has no file for it',
  gone: 'Whapi no longer has the message',
  no_channel: 'its Whapi number is no longer connected',
  filled: 'has a file already; left alone',
  failed: 'failed; try again',
};

/**
 * One line of the by-hand tool's report
 * (`scripts/repair-whapi-media.ts`): the start of our row id, when the
 * message came, its kind, what happened and the size. The file's own
 * name only with `showName`, which the tool sets when one customer was
 * asked about. Never the message's text, a link or a token: neither a
 * row nor a result holds one.
 */
export function retryReportLine(
  row: MissingMediaRow,
  result: RetryResult,
  showName: boolean
): string {
  const name =
    showName && result.fileName ? ` "${logText(result.fileName, 80)}"` : '';
  const size =
    typeof result.fileSize === 'number' ? `, ${result.fileSize} bytes` : '';
  const why = result.reason ? ` (${result.reason})` : '';
  return `${row.id.slice(0, 8)} ${row.created_at.slice(0, 19)}Z ${row.media_type ?? 'unknown type'}${name}: ${OUTCOME_WORDS[result.outcome]}${why}${size}`;
}

/** When this process last tried each row that is still missing its file. */
const lastTried = new Map<string, number>();
/** Stands for "tried, and never to be tried again" in `lastTried`. */
const NEVER_AGAIN = Number.POSITIVE_INFINITY;

/**
 * One pass: read the rows still missing a file, try the ones that are
 * due, and remember when. The row tried longest ago goes first (one
 * never tried before any other, the newest of those first), so when
 * more are due than a pass takes, every one gets its turn.
 */
export async function runInboundMediaRetry(
  db: SupabaseClient,
  nowMs: number = Date.now(),
  tried: Map<string, number> = lastTried
): Promise<RetrySummary> {
  const { rows: candidates, complete } = await findMissingInboundMedia(
    db,
    nowMs
  );
  const due = candidates
    .filter((row) =>
      isRetryDue(
        Date.parse(row.received_late_at ?? row.created_at),
        nowMs,
        tried.get(row.id)
      )
    )
    .sort((a, b) => (tried.get(a.id) ?? -1) - (tried.get(b.id) ?? -1))
    .slice(0, RETRY_BATCH);
  const results = await retryInboundMedia(db, due, {
    deadline: nowMs + RETRY_BUDGET_MS,
  });

  // A row that is no longer read has its file, or is past a day old.
  // When the read stopped at its ceiling a row can be missing from it for
  // neither reason, so nothing is forgotten in that pass.
  if (complete) {
    const stillMissing = new Set(candidates.map((row) => row.id));
    for (const id of [...tried.keys()]) {
      if (!stillMissing.has(id)) tried.delete(id);
    }
  } else {
    console.warn(
      `[inbound-media-retry] more than ${RETRY_SCAN} messages of the last day have no file: only the newest ${RETRY_SCAN} are looked at`
    );
  }
  // A message the gateway no longer has will not come back.
  for (const result of results) {
    tried.set(result.rowId, result.outcome === 'gone' ? NEVER_AGAIN : nowMs);
  }

  return {
    found: candidates.length,
    tried: results.length,
    stored: results.filter((r) => r.outcome === 'stored').length,
    results,
  };
}
