'use client';

import { WORKSPACE_CHANGED_STATUS } from '@/lib/auth/workspace-changed';
import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { holdUnsaved } from '@/lib/app-update/unsaved';
import { BATCH_SEND_ATTEMPTS, batchRetryDelayMs } from '@/lib/broadcast-retry';
import { Contact, MessageTemplate } from '@/types';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import {
  isInQuietHours,
  nextAllowedSendTime,
  type QuietHours,
} from '@/lib/broadcasts/quiet-hours';
import {
  csvValuesForContact,
  indexCsvRowsByPhone,
  resolveVariables,
  type CsvContactRow,
  type VariableMapping,
} from '@/lib/broadcasts/variables';
import {
  COMPASS_AUDIENCE_COLUMNS,
  compassOrderSpec,
  compassRowToCsvRow,
  compassReadIsConsistent,
  COMPASS_CHANGED_DURING_READ,
  COMPASS_CHECK_FAILED,
  normalizeCompassSelection,
  readCompassWindow,
  compassWindowSize,
  type CompassAudienceRow,
  type CompassOrder,
  type CompassSelection,
} from '@/lib/broadcasts/compass-audience';
import { buildCsvContactInsert } from '@/lib/broadcasts/csv-contact-insert';
import {
  capCutoff,
  MESSAGED_STATUSES,
  PENDING_CAMPAIGN_STATUSES,
  willStillSend,
  type PendingCampaign,
} from '@/lib/broadcasts/frequency-cap';
import { completeCampaign } from '@/lib/broadcasts/draft-send';
import { normalizeSkipActiveDays } from '@/lib/broadcasts/active-skip';
import {
  isReplyAssigneeRefusal,
  ReplyAssigneeRefusedError,
} from '@/lib/broadcasts/reply-assignee';
import { partitionRowsByPhone } from '@/lib/contacts/phone-validation';
import { chatTagFilterOrGroup } from '@/lib/chat-tags/tree';
import {
  chunk,
  countIdAudience,
  countPhoneAudience,
  countWholeAudience,
  finalAudience,
  uniqueIds,
  type AudienceCount,
} from '@/lib/broadcasts/audience-sets';
import {
  bankSubTagIds,
  contactIdsForTags,
  intersectIdSets,
  normalizeNarrowing,
  type BankSource,
  type ChatTagMatch,
  type TaggedChat,
} from '@/lib/broadcasts/audience-narrow';

export type { CsvContactRow, VariableMapping };

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export interface AudienceConfig {
  type: 'all' | 'chat_tags' | 'custom_field' | 'csv' | 'compass';
  /**
   * Chat tags (main or sub-tag ids). A contact matches when its chat's
   * main tag or sub-tag is one of them, as in the inbox filter.
   */
  chatTagIds?: string[];
  /**
   * Track D U14: 'any' (default, and when absent) = the chat carries any
   * picked tag; 'all' = it carries every one (a main tag and its
   * sub-tag). Applies to `chatTagIds` only, not the exclude list.
   */
  chatTagMatch?: ChatTagMatch;
  /**
   * Track D U14, "Narrow this audience" (all / chat_tags / custom_field
   * only): keep contacts with a case at one of these banks
   * (`bankSource: 'case'`, any stage) or whose chat sub-tag is named for
   * one (`'chat_tag'`). Values are `case_banks.code`.
   */
  bankCodes?: string[];
  bankSource?: BankSource;
  /** Track D U14: keep contacts whose `lead_source` is any of these. */
  leadSources?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: CsvContactRow[];
  /**
   * Header names of the uploaded CSV (lower-cased), so the personalize
   * step can offer them as variable sources. Set for `csv`, and for
   * `compass` from the step-2 sample's fields.
   */
  csvColumns?: string[];
  /** Which slice of `compass_contacts` a `compass` audience takes. */
  compass?: CompassSelection;
  /**
   * First row of the step-2 sample of a `compass` audience — drives the
   * personalize preview ONLY. The sample is at most a page of the
   * slice, so the send path never reads it: `resolveAudience` re-reads
   * the whole slice from `compass_contacts`.
   */
  compassSample?: CsvContactRow;
  /**
   * The whole step-2 sample — the personalize step's blank-variable
   * warning only. Never read by the send, for the same reason.
   */
  compassSampleRows?: CsvContactRow[];
  /** `compassSelectionKey` of the selection `compassSample` was read for. */
  compassSampleKey?: string;
  /**
   * Contacts whose chat carries any of these chat tags (main or sub) are
   * subtracted from the result, whatever the audience type.
   */
  excludeChatTagIds?: string[];
  /**
   * Frequency cap: drop contacts who were sent any campaign in the last
   * N days (migration 053 — stored in `audience_filter`), or whom another
   * campaign is still going to message. 0/undefined = off. Counts a
   * recipient row at or past 'sent'; a failed send is not a contact who
   * was messaged. Also stored as `broadcasts.skip_recent_days` (301),
   * which the delivery checks again per recipient.
   */
  skipRecentDays?: number;
  /**
   * "Skip numbers with an active chat or an open application"
   * (migration 408, lib/broadcasts/active-skip.ts): drop contacts with a
   * chat that had a message in the last N days, or with a case that is
   * not closed. Always read through `normalizeSkipActiveDays`: absent =
   * ON at the default period (the box is ticked unless the admin unticks
   * it), 0 = off. Also stored as `broadcasts.skip_active_days`, which the
   * delivery checks again per recipient.
   */
  skipActiveDays?: number;
}

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /**
   * Media URL for an IMAGE/VIDEO/DOCUMENT header. Required at send
   * time for media-header templates — Meta rejects the send without
   * it. Passed through as `messageParams.headerMediaUrl`; the builder
   * falls back to the template's stored URL only when this is empty.
   */
  headerMediaUrl?: string;
  /**
   * When set, the campaign is written as 'scheduled' for this instant
   * and delivered by `GET /api/whatsapp/broadcast/cron` instead of from
   * this tab (migration 053).
   */
  scheduledAt?: Date | null;
  /**
   * Do-not-send window. A "send now" that falls inside it is turned
   * into a schedule for the moment the window ends; the cron applies
   * the same rule to a scheduled send.
   */
  quietHours?: QuietHours | null;
  /**
   * Flow started for each recipient on their first reply (migration
   * 054). Persisted on the row; the inbound pipeline reads it.
   */
  followUpFlowId?: string | null;
  /**
   * Auth user id each recipient's first reply is assigned to (migration
   * 404). Persisted on the row; the inbound pipeline reads it.
   */
  replyAssigneeId?: string | null;
  /**
   * Called once the campaign stands: every recipient row exists, or the
   * incomplete row could not be removed (see `completeCampaign`).
   */
  onCampaignCreated?: (broadcastId: string) => void;
  /** Sent from a claimed draft: an incomplete campaign row is removed. */
  fromDraft?: boolean;
}

export interface BroadcastOutcome {
  broadcastId: string;
  /** Set when the campaign was scheduled rather than sent from this tab. */
  scheduledFor: Date | null;
}

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (
    payload: BroadcastPayload
  ) => Promise<BroadcastOutcome>;
  isProcessing: boolean;
  progress: number;
}

/**
 * Resolve the moment a campaign should go out: an explicit schedule,
 * or now — pushed past the quiet-hours window in either case. Null
 * means "send from this tab right now". Pure, so the wizard can show
 * the same answer before the confirm click.
 */
export function resolveSendTime(
  now: Date,
  scheduledAt: Date | null | undefined,
  quietHours: QuietHours | null | undefined
): Date | null {
  const base =
    scheduledAt && scheduledAt.getTime() > now.getTime() ? scheduledAt : null;
  if (!quietHours) return base;
  const at = base ?? now;
  if (!isInQuietHours(at, quietHours)) return base;
  return nextAllowedSendTime(at, quietHours);
}

/** `broadcast_recipients` inserts per request. */
const INSERT_BATCH_SIZE = 200;
const INSERT_CONCURRENCY = 4;

/**
 * How often the tab re-reads the broadcast row while a server-side
 * delivery pass runs — only for campaigns bigger than one pass
 * (RESUME_MAX_PER_REQUEST), which need the next pass started after
 * this one releases its lock.
 */
const PASS_POLL_MS = 3000;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Rows per page when reading a whole audience. PostgREST silently caps
 * every response at its `max-rows` (1 000 on a stock Supabase), so a
 * single unbounded `select` of an audience bigger than that sent the
 * campaign to the first 1 000 contacts and dropped the rest without a
 * word.
 */
const AUDIENCE_PAGE = 1000;

type PageResult<T> = PromiseLike<{
  data: T[] | null;
  error: { message: string } | null;
}>;

/**
 * Read every row of a query, page by page. Stops on an EMPTY page
 * rather than a short one: an install whose `max-rows` is below
 * AUDIENCE_PAGE answers every page short, and treating that as the end
 * would reintroduce the truncation this exists to prevent. The query
 * must have a stable order for the offsets to mean anything.
 */
async function fetchAllPages<T>(
  page: (from: number, to: number) => PageResult<T>,
  what: string
): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await page(
      rows.length,
      rows.length + AUDIENCE_PAGE - 1
    );
    if (error) throw new Error(`Failed to fetch ${what}: ${error.message}`);
    if (!data || data.length === 0) return rows;
    rows.push(...data);
  }
}

/**
 * The rows a `compass` audience is drawn from, in the selection's order:
 * customers with a phone (so "100 numbers" means 100 numbers), ordered
 * with `id` as a tiebreak in the same direction so offsets are stable.
 * Shared by the wizard's count and sample and by the send, so the slice
 * the admin previewed is the slice that is sent.
 */
export function compassAudienceQuery(
  supabase: ReturnType<typeof createClient>,
  accountId: string,
  order: CompassOrder
) {
  const spec = compassOrderSpec(order);
  return supabase
    .from('compass_contacts')
    .select(COMPASS_AUDIENCE_COLUMNS)
    .eq('account_id', accountId)
    .not('phone_normalized', 'is', null)
    .order(spec.column, { ascending: spec.ascending, nullsFirst: false })
    .order('id', { ascending: spec.ascending });
}

/**
 * Read a `compass` audience's window, bracketed by a check that the list
 * did not change underneath the offset paging (see
 * `compassReadIsConsistent`): the newest `updated_at` and the filtered
 * count before, the count and the rows stamped since after. Throws
 * rather than return a window that may hold the wrong customers.
 */
async function readCompassAudience(
  supabase: ReturnType<typeof createClient>,
  accountId: string,
  selection: CompassSelection
): Promise<CompassAudienceRow[]> {
  const filteredCount = async () => {
    const { count, error } = await supabase
      .from('compass_contacts')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
      .not('phone_normalized', 'is', null);
    if (error || count === null) throw new Error(COMPASS_CHECK_FAILED);
    return count;
  };

  // Every row, phone or not: setting or clearing a phone moves a row in
  // or out of the filtered list, and the sync stamps it either way.
  const newest = await supabase
    .from('compass_contacts')
    .select('updated_at')
    .eq('account_id', accountId)
    .order('updated_at', { ascending: false, nullsFirst: false })
    .limit(1);
  if (newest.error) throw new Error(COMPASS_CHECK_FAILED);
  // Kept as the string Postgres sent: through a JS Date it would lose
  // its microseconds, and the newest row would count as changed.
  const marker = (newest.data?.[0]?.updated_at as string | undefined) ?? null;
  const countBefore = await filteredCount();

  let requests = 0;
  const rows = await readCompassWindow<CompassAudienceRow>(
    (from, to) => {
      requests++;
      return compassAudienceQuery(supabase, accountId, selection.order).range(
        from,
        to
      );
    },
    selection,
    AUDIENCE_PAGE,
    'Compass contacts'
  );
  // One request is one statement, which is already a snapshot — the
  // usual "100 numbers" window. Judging it anyway would abort a send
  // over an ERP edit to some unrelated customer. A `limit: null` read
  // always ends with an extra (empty) request, so it is always judged.
  if (requests <= 1) return rows;

  const countAfter = await filteredCount();
  // With no row before the read (no marker), any row now is a change.
  let changed = supabase
    .from('compass_contacts')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', accountId);
  if (marker !== null) changed = changed.gt('updated_at', marker);
  const changedRes = await changed;
  if (changedRes.error || changedRes.count === null) {
    throw new Error(COMPASS_CHECK_FAILED);
  }

  if (
    !compassReadIsConsistent({
      before: { count: countBefore },
      after: { count: countAfter, changedSince: changedRes.count },
    })
  ) {
    throw new Error(COMPASS_CHANGED_DURING_READ);
  }
  return rows;
}

interface ResumeResponse {
  error?: string;
  code?: string;
  /** Recipients left for a further pass (backlog over one pass's cap). */
  remaining?: number;
}

/**
 * Deliver a broadcast's pending recipients through
 * `POST /api/whatsapp/broadcast/[id]/resume`, which runs the fan-out
 * server-side. Returns once the last pass has been CLAIMED — the
 * messages go out after this resolves, and the detail page polls the
 * row for progress.
 *
 * One pass covers up to RESUME_MAX_PER_REQUEST recipients. For a
 * bigger campaign the tab waits for each pass to release the delivery
 * lock and starts the next, so the whole audience still goes out from
 * one click; if the tab closes in between, the leftovers stay
 * 'pending' and the detail page offers Resume.
 *
 * A pass that stopped early (the number failed, its daily limit, quiet
 * hours) also leaves recipients for Resume: starting it again at once
 * would stop at the same customer, for ever.
 */
export async function deliverOnServer(
  supabase: ReturnType<typeof createClient>,
  broadcastId: string,
  total: number,
  onProgress: (pct: number) => void = () => {}
): Promise<void> {
  let lastRemaining = Infinity;
  for (let pass = 0; ; pass++) {
    let res: Response;
    let data: ResumeResponse = {};
    // Wait out a 429 rather than failing the campaign; nothing else is
    // retried (see batchRetryDelayMs).
    for (let attempt = 1; ; attempt++) {
      res = await fetch(
        `/api/whatsapp/broadcast/${encodeURIComponent(broadcastId)}/resume`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'pending' }),
        }
      );
      data = await res.json().catch(() => ({}));
      const retryIn =
        !res.ok && attempt < BATCH_SEND_ATTEMPTS
          ? batchRetryDelayMs(res.status, res.headers.get('Retry-After'))
          : null;
      if (retryIn === null) break;
      await sleep(retryIn);
    }

    if (res.status === 409) {
      // A pass is still running (ours, from the previous iteration, if
      // its lock outlived the last poll). Wait for it, then go again.
      await waitForDeliveryPass(supabase, broadcastId, total, onProgress);
      if (await passStopped(supabase, broadcastId)) return;
      continue;
    }
    // Another workspace is active now: no pass will be started from here.
    if (res.status === WORKSPACE_CHANGED_STATUS) {
      throw new Error(data.error || 'You have switched to another workspace');
    }
    if (!res.ok) {
      if (data.code === 'nothing_to_resume') {
        // Every recipient is terminal: no usable phone, opted out, or a
        // concurrent Resume took the rest. The route has settled the
        // campaign's status from the rows.
        return;
      }
      // Someone stopped it: its page resumes it.
      if (data.code === 'campaign_stopped') return;
      // The window began between two passes: a pause, not a failure. The
      // rest stay pending for Resume.
      if (data.code === 'quiet_hours' && pass > 0) return;
      throw new Error(data.error || 'Failed to start the broadcast delivery');
    }
    // No smaller than before the last pass: it sent nobody.
    if (!data.remaining || data.remaining >= lastRemaining) return;
    lastRemaining = data.remaining;
    await waitForDeliveryPass(supabase, broadcastId, total, onProgress);
    if (await passStopped(supabase, broadcastId)) return;
  }
}

/**
 * Whether the last pass stopped before its end: it writes the reason on
 * the recipient it stopped at, which stays pending. A failed read counts
 * as stopped; Resume is always there.
 */
async function passStopped(
  supabase: ReturnType<typeof createClient>,
  broadcastId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('broadcast_recipients')
    .select('id')
    .eq('broadcast_id', broadcastId)
    .eq('status', 'pending')
    .not('error_message', 'is', null)
    .limit(1);
  return Boolean(error) || (data ?? []).length > 0;
}

/** Poll until the running delivery pass releases its lock. */
async function waitForDeliveryPass(
  supabase: ReturnType<typeof createClient>,
  broadcastId: string,
  total: number,
  onProgress: (pct: number) => void
): Promise<void> {
  for (;;) {
    await sleep(PASS_POLL_MS);
    const { data } = await supabase
      .from('broadcasts')
      .select('delivery_locked_at, sent_count, failed_count')
      .eq('id', broadcastId)
      .maybeSingle();
    if (!data) return;
    const done = (data.sent_count ?? 0) + (data.failed_count ?? 0);
    onProgress(30 + Math.min(60, Math.round((done / Math.max(total, 1)) * 60)));
    if (!data.delivery_locked_at) return;
  }
}

/** Drop the join column an `!inner` filter embeds on each contact. */
function stripEmbed<T extends object>(row: T, key: string): Contact {
  const contact = { ...row } as Record<string, unknown>;
  delete contact[key];
  return contact as unknown as Contact;
}

type Supabase = ReturnType<typeof createClient>;

/**
 * Ids per `.in()` request. PostgREST echoes the filter back in the
 * `Content-Location` header, so a long list overflows the reverse proxy
 * (see `upsertCsvContacts`); 200 uuids keeps it near 8 KB.
 */
const ID_CHUNK = 200;

/**
 * Contacts whose chat carries any of these chat tags, main or sub (one
 * conversation per contact). Read through `conversations`, so RLS
 * scopes it as the inbox is scoped. No usable id → no contacts.
 */
async function fetchChatTaggedContactIds(
  supabase: Supabase,
  chatTagIds: readonly string[] | undefined,
  mode: ChatTagMatch = 'any'
): Promise<string[]> {
  const group = chatTagFilterOrGroup(chatTagIds ?? []);
  if (!group) return [];
  // The OR group narrows in SQL for both modes ('all' implies 'any');
  // 'all' is then settled on the two tag columns by `contactIdsForTags`.
  const rows = await fetchAllPages<TaggedChat>(
    (from, to) =>
      supabase
        .from('conversations')
        .select('contact_id, chat_tag_id, chat_sub_tag_id')
        .or(group)
        .is('personal_owner_id', null)
        .order('id')
        .range(from, to),
    'chat-tagged conversations'
  );
  return contactIdsForTags(rows, chatTagIds ?? [], mode);
}

/**
 * The "Narrow this audience" filters as one id set, or null when none is
 * set (track D U14). Bank from a case: contacts with any case at one of
 * the banks (`cases.contact_id`, every stage); from a chat tag: contacts
 * whose chat sub-tag is named for one. Lead source: `contacts.lead_source`
 * (migration 249). Read under the caller's RLS, like everything else.
 */
async function fetchNarrowingIds(
  supabase: Supabase,
  audience: AudienceConfig
): Promise<Set<string> | null> {
  const n = normalizeNarrowing(audience);
  let bankIds: Set<string> | null = null;
  if (n.bankCodes.length > 0) {
    if (n.bankSource === 'case') {
      const rows = await fetchAllPages<{ contact_id: string | null }>(
        (from, to) =>
          supabase
            .from('cases')
            .select('contact_id')
            .in('bank_code', n.bankCodes)
            .not('contact_id', 'is', null)
            .order('id')
            .range(from, to),
        'cases for the bank filter'
      );
      bankIds = new Set(uniqueIds(rows.map((r) => r.contact_id)));
    } else {
      const [tags, banks] = await Promise.all([
        supabase.from('chat_tags').select('id, parent_id, name'),
        supabase
          .from('case_banks')
          .select('code, name')
          .in('code', n.bankCodes),
      ]);
      if (tags.error) throw new Error(tags.error.message);
      if (banks.error) throw new Error(banks.error.message);
      const subIds = bankSubTagIds(tags.data ?? [], banks.data ?? []);
      bankIds = new Set(await fetchChatTaggedContactIds(supabase, subIds));
    }
  }
  let sourceIds: Set<string> | null = null;
  if (n.leadSources.length > 0) {
    const rows = await fetchAllPages<{ id: string }>(
      (from, to) =>
        supabase
          .from('contacts')
          .select('id')
          .in('lead_source', n.leadSources)
          .order('id')
          .range(from, to),
      'contacts for the lead-source filter'
    );
    sourceIds = new Set(rows.map((r) => r.id));
  }
  return intersectIdSets([bankIds, sourceIds]);
}

/** Full contact rows for ids, a chunk per request. */
async function fetchContactsByIds(
  supabase: Supabase,
  ids: readonly string[]
): Promise<Contact[]> {
  const contacts: Contact[] = [];
  for (const slice of chunk(ids, ID_CHUNK)) {
    const { data, error } = await supabase
      .from('contacts')
      .select('*')
      .in('id', slice);
    if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
    contacts.push(...((data ?? []) as Contact[]));
  }
  return contacts;
}

/** Every opted-out contact the caller can see (a small set, migration 076). */
async function fetchOptedOutContactIds(supabase: Supabase): Promise<string[]> {
  const rows = await fetchAllPages<{ id: string }>(
    (from, to) =>
      supabase
        .from('contacts')
        .select('id')
        .not('opted_out_at', 'is', null)
        .order('id')
        .range(from, to),
    'opted-out contacts'
  );
  return rows.map((r) => r.id);
}

/**
 * Contacts the frequency cap leaves out: sent any campaign in the last
 * `days`, or pending in a campaign that will still go out. None when the
 * cap is off. Shared by the send and the wizard's count.
 */
async function fetchCappedContactIds(
  supabase: Supabase,
  days: number | undefined
): Promise<string[]> {
  if (!days || days <= 0) return [];
  const cutoff = capCutoff(days);
  const [recent, pending] = await Promise.all([
    fetchAllPages<{ contact_id: string | null }>(
      (from, to) =>
        supabase
          .from('broadcast_recipients')
          .select('contact_id')
          .in('status', MESSAGED_STATUSES)
          .gte('sent_at', cutoff)
          .order('id')
          .range(from, to),
      'recent recipients for the frequency cap'
    ),
    fetchAllPages<{ contact_id: string; broadcasts: PendingCampaign }>(
      (from, to) =>
        supabase
          .from('broadcast_recipients')
          .select(
            'contact_id, broadcasts!inner(status, scheduled_at, created_at)'
          )
          .eq('status', 'pending')
          .not('contact_id', 'is', null)
          .in('broadcasts.status', PENDING_CAMPAIGN_STATUSES)
          .order('id')
          .range(from, to) as unknown as PageResult<{
          contact_id: string;
          broadcasts: PendingCampaign;
        }>,
      'pending recipients for the frequency cap'
    ),
  ]);
  const waiting = pending.filter((r) => willStillSend(r.broadcasts));
  return uniqueIds([...recent, ...waiting].map((r) => r.contact_id));
}

/**
 * Contacts "skip an active chat or an open application" leaves out
 * (migration 408): a chat with a message in the last `days`, or a case
 * that is not closed. Read as `normalizeSkipActiveDays` reads it, so an
 * absent value is the default period and only 0 asks nothing. Shared by
 * the send and the wizard's count. A read that fails throws: it must
 * never pass for "nobody is busy".
 */
async function fetchBusyContactIds(
  supabase: Supabase,
  value: number | undefined
): Promise<string[]> {
  const days = normalizeSkipActiveDays(value);
  if (days === 0) return [];
  const { data, error } = await supabase.rpc('broadcast_busy_contacts', {
    p_days: days,
  });
  if (error || !Array.isArray(data)) {
    throw new Error(
      'Could not check active chats and open applications: ' +
        (error?.message || 'the answer was not a list')
    );
  }
  return uniqueIds(data.filter((id): id is string => typeof id === 'string'));
}

export interface AudienceEstimate extends AudienceCount {
  /**
   * A Compass slice is counted by its size: its numbers are only read
   * at send, so exclusions, opt-outs, the frequency cap and the active
   * chats and open applications may still lower it.
   */
  approximate: boolean;
}

/**
 * How many contacts `resolveAudience` will produce, and how many
 * opted-out customers it leaves out — the wizard's count in steps 2
 * and 4. Null while the audience is not configured.
 */
export async function estimateAudience(
  supabase: Supabase,
  accountId: string | null,
  audience: AudienceConfig
): Promise<AudienceEstimate | null> {
  const field = audience.customField;
  if (audience.type === 'compass') {
    if (!accountId) return null;
    const { count, error } = await supabase
      .from('compass_contacts')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
      .not('phone_normalized', 'is', null);
    if (error) throw new Error(error.message);
    const size = compassWindowSize(
      normalizeCompassSelection(audience.compass),
      count ?? 0
    );
    return { recipients: size, optedOut: 0, busy: 0, approximate: true };
  }
  if (
    (audience.type === 'chat_tags' && !audience.chatTagIds?.length) ||
    (audience.type === 'custom_field' && !(field?.fieldId && field.value)) ||
    (audience.type === 'csv' && !audience.csvContacts?.length)
  ) {
    return null;
  }

  const [excludedIds, cappedIds, optedOutIds, busyIds, narrow] =
    await Promise.all([
      fetchChatTaggedContactIds(supabase, audience.excludeChatTagIds),
      fetchCappedContactIds(supabase, audience.skipRecentDays),
      fetchOptedOutContactIds(supabase),
      fetchBusyContactIds(supabase, audience.skipActiveDays),
      audience.type === 'csv' ? null : fetchNarrowingIds(supabase, audience),
    ]);
  const excluded = new Set([...excludedIds, ...cappedIds]);
  const optedOut = new Set(optedOutIds);
  // Kept apart from `excluded` (the send merges them) so the count can
  // say how many only this rule holds back.
  const busy = new Set(busyIds);
  const inNarrow = (id: string) => !narrow || narrow.has(id);

  if (audience.type === 'all' && narrow) {
    // A narrowed whole list is counted through the contact rows, as the
    // send reads them.
    const visible = (await fetchContactsByIds(supabase, [...narrow])).map(
      (c) => c.id
    );
    return {
      ...countIdAudience(visible, excluded, optedOut, busy),
      approximate: false,
    };
  }
  if (audience.type === 'all') {
    const { count, error } = await supabase
      .from('contacts')
      .select('id', { count: 'exact', head: true });
    if (error) throw new Error(error.message);
    return {
      ...countWholeAudience(count ?? 0, excluded, optedOut, busy),
      approximate: false,
    };
  }
  if (audience.type === 'chat_tags') {
    // Through the contact rows, as the send reads them.
    const ids = (
      await fetchChatTaggedContactIds(
        supabase,
        audience.chatTagIds,
        normalizeNarrowing(audience).chatTagMatch
      )
    ).filter(inNarrow);
    const visible = (await fetchContactsByIds(supabase, ids)).map((c) => c.id);
    return {
      ...countIdAudience(visible, excluded, optedOut, busy),
      approximate: false,
    };
  }
  if (audience.type === 'custom_field' && field) {
    const rows = await fetchAllPages<{ id: string }>(
      (from, to) =>
        customFieldPage<{ id: string }>(supabase, 'id', field, from, to),
      'contacts for the custom-field filter'
    );
    return {
      ...countIdAudience(
        rows.map((r) => r.id).filter(inNarrow),
        excluded,
        optedOut,
        busy
      ),
      approximate: false,
    };
  }
  // CSV: rows become contacts by normalized phone at send.
  const keys = uniqueIds(
    (audience.csvContacts ?? []).map((r) => normalizePhone(r.phone))
  );
  const existing = new Map<string, { id: string; optedOut: boolean }>();
  for (const slice of chunk(keys, ID_CHUNK)) {
    const { data, error } = await supabase
      .from('contacts')
      .select('id, phone, opted_out_at')
      .in('phone_normalized', slice);
    if (error) throw new Error(error.message);
    for (const c of data ?? []) {
      const key = normalizePhone(c.phone ?? '');
      if (key) existing.set(key, { id: c.id, optedOut: !!c.opted_out_at });
    }
  }
  return {
    ...countPhoneAudience(keys, existing, excluded, busy),
    approximate: false,
  };
}

/**
 * Contacts matching a custom-field rule: the condition applies to the
 * embedded value row, and `!inner` keeps only contacts that have a
 * matching one. "contains" is a case-insensitive `ilike`.
 */
function customFieldPage<T>(
  supabase: Supabase,
  columns: string,
  { fieldId, operator, value }: CustomFieldFilter,
  from: number,
  to: number
): PageResult<T> {
  // A plain string: the typed select parser cannot read a template.
  const select: string = `${columns}, contact_custom_values!inner(value)`;
  let query = supabase
    .from('contacts')
    .select(select)
    .eq('contact_custom_values.custom_field_id', fieldId);
  if (operator === 'is') query = query.eq('contact_custom_values.value', value);
  else if (operator === 'is_not')
    query = query.neq('contact_custom_values.value', value);
  else if (operator === 'contains')
    query = query.ilike('contact_custom_values.value', `%${value}%`);
  return query.order('id').range(from, to) as unknown as PageResult<T>;
}

/** contactId → (customFieldId → value). */
type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Bulk-fetch contact_custom_values for a set of contacts. Returns an
 * index keyed by contact_id → field_id → value.
 */
async function fetchCustomValueIndex(
  supabase: ReturnType<typeof createClient>,
  contactIds: string[]
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  if (contactIds.length === 0) return index;

  // Supabase PostgREST caps the .in(...) IN-clause roughly at 1000
  // values. Page through to stay safe.
  //
  // Keep this page well under that cap for a second reason: PostgREST
  // echoes the whole `?contact_id=in.(...)` filter back in the
  // `Content-Location` response header, and 500 uuids is already ~20 KB
  // of header for a reverse proxy to buffer (see docs/docker.md, and
  // the chunked lookup in upsertCsvContacts below).
  const PAGE = 500;
  for (let i = 0; i < contactIds.length; i += PAGE) {
    const slice = contactIds.slice(i, i + PAGE);
    const { data } = await supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice);

    for (const row of data ?? []) {
      const bucket = index.get(row.contact_id) ?? new Map<string, string>();
      bucket.set(row.custom_field_id, row.value ?? '');
      index.set(row.contact_id, bucket);
    }
  }
  return index;
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  /**
   * The audience's contacts, plus the CSV-shaped rows they were made
   * from (a CSV upload, or a Compass slice) so a `csv_column` mapping
   * can read each recipient's own row.
   */
  async function resolveAudience(
    audience: AudienceConfig
  ): Promise<{ contacts: Contact[]; csvRows: CsvContactRow[] }> {
    const supabase = createClient();

    let contacts: Contact[] = [];
    let csvRows: CsvContactRow[] = [];

    // Track D U14 filters; not offered for CSV / Compass lists.
    const narrow =
      audience.type === 'csv' || audience.type === 'compass'
        ? null
        : await fetchNarrowingIds(supabase, audience);

    if (audience.type === 'all' && narrow) {
      contacts = await fetchContactsByIds(supabase, [...narrow]);
    } else if (audience.type === 'all') {
      contacts = await fetchAllPages<Contact>(
        (from, to) =>
          supabase.from('contacts').select('*').order('id').range(from, to),
        'contacts'
      );
    } else if (audience.type === 'chat_tags' && audience.chatTagIds?.length) {
      contacts = await fetchContactsByIds(
        supabase,
        await fetchChatTaggedContactIds(
          supabase,
          audience.chatTagIds,
          normalizeNarrowing(audience).chatTagMatch
        )
      );
    } else if (audience.type === 'custom_field' && audience.customField) {
      contacts = await resolveCustomFieldAudience(
        supabase,
        audience.customField
      );
    } else if (audience.type === 'csv' && audience.csvContacts) {
      csvRows = audience.csvContacts;
      contacts = await upsertCsvContacts(supabase, csvRows);
    } else if (audience.type === 'compass') {
      // Compass customers live in `compass_contacts`, not `contacts`, so
      // they go through the CSV path to become real contacts (deduped
      // on the normalized phone, created when missing). The slice is
      // read here, in full — never the wizard's sample. A number the
      // contact rules refuse is dropped exactly as a CSV upload's is.
      if (!accountId) {
        throw new Error('Your profile is not linked to an account.');
      }
      const selection = normalizeCompassSelection(audience.compass);
      // This runs before the broadcast row exists, so a read that
      // fails its consistency check throws with nothing created.
      const rows = await readCompassAudience(supabase, accountId, selection);
      csvRows = partitionRowsByPhone(rows.map(compassRowToCsvRow)).valid;
      contacts = await upsertCsvContacts(supabase, csvRows);
    }

    // Exclude chat tags, the frequency cap and the contacts with an active
    // chat or an open application (408), then every customer who
    // asked not to be messaged — for every audience type, CSV and Compass included
    // (their rows are real contacts by now, opt-out stamp and all).
    // This runs before the broadcast row exists, so a busy read that
    // fails throws with no campaign created (a CSV's or Compass slice's
    // new contacts are already saved by then, as with the reads beside
    // it), never sending to everyone.
    const excluded = new Set([
      ...(await fetchChatTaggedContactIds(
        supabase,
        audience.excludeChatTagIds
      )),
      ...(await fetchCappedContactIds(supabase, audience.skipRecentDays)),
      ...(await fetchBusyContactIds(supabase, audience.skipActiveDays)),
    ]);
    contacts = finalAudience(contacts, excluded);
    if (narrow) contacts = contacts.filter((c) => narrow.has(c.id));

    return { contacts, csvRows };
  }

  /**
   * CSV uploads arrive as raw phone/name pairs, not DB rows. Before we
   * can insert broadcast_recipients (whose contact_id FKs contacts.id),
   * we need real contacts.id UUIDs. So: look up each CSV phone in the
   * caller's contacts table; insert any that don't exist; return the
   * resolved set.
   *
   * Pre-existing implementation synthesized `csv-N` strings as
   * contact_id, which failed the UUID cast on insert — every CSV
   * broadcast silently created zero recipients.
   */
  async function upsertCsvContacts(
    supabase: ReturnType<typeof createClient>,
    csvRows: CsvContactRow[]
  ): Promise<Contact[]> {
    if (csvRows.length === 0) return [];

    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      throw new Error('You are not signed in.');
    }
    if (!accountId) {
      throw new Error('Your profile is not linked to an account.');
    }

    // De-duplicate by NORMALIZED phone (digits only), within the CSV and
    // against the database. Contacts are unique per account on
    // `phone_normalized` (migration 022), so "+971 50 123 4567" in the
    // file and "971501234567" already in the CRM — whoever on the team
    // created it — are the same contact. Matching on the raw string and
    // only the current user's rows tripped that unique index with
    // "duplicate key value violates idx_contacts_account_phone_normalized".
    const uniqueByPhone = new Map<string, CsvContactRow>();
    for (const row of csvRows) {
      const key = normalizePhone(row.phone);
      if (key && !uniqueByPhone.has(key)) uniqueByPhone.set(key, row);
    }
    const keys = [...uniqueByPhone.keys()];

    // Look up existing contacts account-wide (RLS scopes the account) on
    // the same normalized column the index uses.
    //
    // This was a single round trip for the whole file until a ~400-row
    // CSV came back as a wall of Cloudflare "502 Bad gateway" HTML in
    // place of an error message. The request was fine: PostgREST echoes
    // the entire `?phone_normalized=in.(...)` filter back in the
    // `Content-Location` RESPONSE header, so a long list overflows the
    // reverse proxy's response-header buffer and the call fails 502
    // while the identical query straight to PostgREST returns 200.
    // Chunking bounds that header from the app's side, whatever proxy
    // an install sits behind; 200 matches INSERT_CHUNK below and keeps
    // the echoed header near 2 KB.
    const LOOKUP_CHUNK = 200;
    const byPhone = new Map<string, Contact>();
    for (let i = 0; i < keys.length; i += LOOKUP_CHUNK) {
      const { data: existing, error: lookupErr } = await supabase
        .from('contacts')
        .select('*')
        .in('phone_normalized', keys.slice(i, i + LOOKUP_CHUNK));
      if (lookupErr) {
        throw new Error(`Failed to look up CSV contacts: ${lookupErr.message}`);
      }
      for (const c of (existing ?? []) as Contact[]) {
        const key = normalizePhone(c.phone ?? '');
        if (key) byPhone.set(key, c);
      }
    }

    // Insert only missing contacts, in one batch per 200 rows (PostgREST
    // has a default payload cap — 200 keeps individual requests small).
    const missing = keys
      .filter((k) => !byPhone.has(k))
      .map((k) =>
        buildCsvContactInsert(user.id, accountId, uniqueByPhone.get(k)!)
      );

    const INSERT_CHUNK = 200;
    for (let i = 0; i < missing.length; i += INSERT_CHUNK) {
      const chunk = missing.slice(i, i + INSERT_CHUNK);
      const { data: inserted, error: insertErr } = await supabase
        .from('contacts')
        .insert(chunk)
        .select();
      if (insertErr) {
        throw new Error(`Failed to create CSV contacts: ${insertErr.message}`);
      }
      for (const c of (inserted ?? []) as Contact[]) {
        const key = normalizePhone(c.phone ?? '');
        if (key) byPhone.set(key, c);
      }
    }

    // Preserve input order so analytics roughly matches the CSV order.
    return keys
      .map((k) => byPhone.get(k))
      .filter((c): c is Contact => Boolean(c));
  }

  async function resolveCustomFieldAudience(
    supabase: ReturnType<typeof createClient>,
    filter: CustomFieldFilter
  ): Promise<Contact[]> {
    // One filtered query over contacts (`customFieldPage`) — same
    // semantics as matching contact_custom_values first, without
    // shipping the id list back up in a URL.
    const rows = await fetchAllPages<
      Contact & { contact_custom_values: unknown }
    >(
      (from, to) =>
        customFieldPage<Contact & { contact_custom_values: unknown }>(
          supabase,
          '*',
          filter,
          from,
          to
        ),
      'contacts for the custom-field filter'
    );
    return rows.map((row) => stripEmbed(row, 'contact_custom_values'));
  }

  async function createAndSendBroadcast(
    payload: BroadcastPayload
  ): Promise<BroadcastOutcome> {
    setIsProcessing(true);
    setProgress(0);

    const supabase = createClient();

    // Decided once, up front, so the row is written in its final state:
    // either this tab sends it now, or the cron sends it at `sendAt`.
    const sendAt = resolveSendTime(
      new Date(),
      payload.scheduledAt ?? null,
      payload.quietHours ?? null
    );

    // From the first read to the last pass this tab drives the campaign,
    // also after its screen broke: no reload nobody pressed until it ends.
    const mayReload = holdUnsaved(() => true);
    try {
      // ── Step 0: Resolve current user ──────────────────────────────
      // broadcasts.user_id is NOT NULL + guarded by RLS
      // (auth.uid() = user_id). Without this, the INSERT below was
      // silently failing with 23502 / 42501 — the wizard would
      // no-op with no feedback.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        throw new Error('You are not signed in.');
      }
      if (!accountId) {
        throw new Error('Your profile is not linked to an account.');
      }

      // ── Step 1: Resolve audience contacts ─────────────────────────
      setProgress(5);
      const { contacts, csvRows } = await resolveAudience(payload.audience);

      if (contacts.length === 0) {
        throw new Error('No contacts found for this audience.');
      }

      // Media-header templates (image/video/document) require a media
      // URL on every send. Collected in the personalize step and applied
      // to all recipients; falls back to the template's stored URL on the
      // server when omitted. Persisted on the row (migration 053) so a
      // scheduled or resumed pass sends the same asset.
      const headerType = payload.template.header_type;
      const isMediaHeader =
        headerType === 'image' ||
        headerType === 'video' ||
        headerType === 'document';
      const headerMediaUrl = payload.headerMediaUrl?.trim();
      const messageParams =
        isMediaHeader && headerMediaUrl ? { headerMediaUrl } : undefined;

      // ── Step 2: Create broadcast row ──────────────────────────────
      setProgress(10);
      // 0 = the box was unticked: the row then names no `skip_active_days`,
      // and the delivery does not apply the rule either.
      const activeDays = normalizeSkipActiveDays(
        payload.audience.skipActiveDays
      );
      const insertCampaign = (cap: { skip_recent_days?: number }) =>
        supabase
          .from('broadcasts')
          .insert({
            user_id: user.id,
            account_id: accountId,
            name: payload.name,
            template_name: payload.template.name,
            template_language: payload.template.language ?? 'en_US',
            template_variables: payload.variables,
            audience_filter: {
              type: payload.audience.type,
              chatTagIds: payload.audience.chatTagIds,
              // Track D U14: only written when set, so an old reader (and
              // an unchanged campaign) sees today's shape.
              chatTagMatch:
                payload.audience.chatTagMatch === 'all' ? 'all' : undefined,
              bankCodes: payload.audience.bankCodes?.length
                ? payload.audience.bankCodes
                : undefined,
              bankSource: payload.audience.bankCodes?.length
                ? (payload.audience.bankSource ?? 'case')
                : undefined,
              leadSources: payload.audience.leadSources?.length
                ? payload.audience.leadSources
                : undefined,
              customField: payload.audience.customField,
              excludeChatTagIds: payload.audience.excludeChatTagIds,
              skipRecentDays: payload.audience.skipRecentDays || undefined,
              // Always written, 0 included: an absent value reads as ON.
              skipActiveDays: activeDays,
              compass:
                payload.audience.type === 'compass'
                  ? normalizeCompassSelection(payload.audience.compass)
                  : undefined,
            },
            header_media_url: messageParams?.headerMediaUrl ?? null,
            quiet_hours: payload.quietHours ?? null,
            follow_up_flow_id: payload.followUpFlowId ?? null,
            reply_assignee_id: payload.replyAssigneeId ?? null,
            scheduled_at: sendAt ? sendAt.toISOString() : null,
            status: sendAt ? 'scheduled' : 'sending',
            // The counters are the server's (migration 331).
            total_recipients: contacts.length,
            // No fallback for a database without this column (pre-408):
            // it has no `broadcast_busy_contacts` either, so
            // resolveAudience already refused and nothing was built.
            ...(activeDays > 0 ? { skip_active_days: activeDays } : {}),
            ...cap,
          })
          .select()
          .single();
      const days = payload.audience.skipRecentDays ?? 0;
      let created = await insertCampaign(
        days > 0 ? { skip_recent_days: days } : {}
      );
      // Before migration 301 the cap is the one applied above, only.
      // The retry still carries `skip_active_days`: only the cap's
      // column is dropped.
      if (
        days > 0 &&
        (created.error?.code === 'PGRST204' || created.error?.code === '42703')
      ) {
        created = await insertCampaign({});
      }
      const { data: broadcast, error: broadcastError } = created;

      if (broadcastError || !broadcast) {
        // The person named for the replies stopped being live staff after
        // the wizard listed them (404's row rule): the wizard has its own
        // words for that, and asks for the team list again.
        if (isReplyAssigneeRefusal(broadcastError)) {
          throw new ReplyAssigneeRefusedError();
        }
        throw new Error(
          `Failed to create broadcast: ${broadcastError?.message ?? 'unknown error'}`
        );
      }

      // ── Step 3: Insert recipient rows ─────────────────────────────
      // Custom values are fetched BEFORE the insert so each row can
      // carry its resolved template params. Those params are what makes
      // the campaign resumable server-side (issue #472): the send loop
      // below runs in this browser tab, and if the tab goes away the
      // only record of what {{1}} should be for each contact is this
      // column. Resolving once here also means the resume sends exactly
      // what this pass would have.
      // A `csv_column` mapping reads the recipient's own CSV row: the
      // contact row we upserted may pre-date the upload and carry a
      // different name, but the column the admin picked is what they
      // saw in the file, so that is what goes out. A Compass slice is
      // indexed the same way, from the rows resolveAudience read.
      await completeCampaign({
        fromDraft: payload.fromDraft === true,
        discard: () =>
          supabase
            .from('broadcasts')
            .delete()
            .eq('id', broadcast.id)
            .select('id'),
        // The status is the server's too (migration 331).
        markFailed: () =>
          fetch(
            `/api/whatsapp/broadcast/${encodeURIComponent(broadcast.id)}/fail`,
            {
              method: 'POST',
            }
          ),
        onCampaignCreated: () => payload.onCampaignCreated?.(broadcast.id),
        prepare: async () => {
          setProgress(20);
          const customValueIndex = await fetchCustomValueIndex(
            supabase,
            contacts.map((c) => c.id)
          );
          const csvIndex = indexCsvRowsByPhone(csvRows);
          const paramsByContact = new Map(
            contacts.map((contact) => [
              contact.id,
              resolveVariables(
                payload.variables,
                contact,
                customValueIndex.get(contact.id),
                csvValuesForContact(csvIndex, contact)
              ),
            ])
          );
          const recipientRows = contacts.map((contact) => ({
            broadcast_id: broadcast.id,
            contact_id: contact.id,
            template_params: paramsByContact.get(contact.id) ?? [],
          }));

          // A few inserts in flight at once: each is a tunnel round trip,
          // and they are independent rows.
          const batches: (typeof recipientRows)[] = [];
          for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
            batches.push(recipientRows.slice(i, i + INSERT_BATCH_SIZE));
          }
          for (let i = 0; i < batches.length; i += INSERT_CONCURRENCY) {
            const results = await Promise.all(
              batches
                .slice(i, i + INSERT_CONCURRENCY)
                .map((batch) =>
                  supabase.from('broadcast_recipients').insert(batch)
                )
            );
            const failedAt = results.findIndex((r) => r.error);
            if (failedAt !== -1) {
              const recipientError = results[failedAt].error!;
              // Previous impl logged and marched on — the broadcast then ran
              // with an incomplete recipient set, so webhook status updates
              // couldn't find some rows and the aggregate counts drifted.
              // Throw before anything is sent: completeCampaign drops the
              // campaign (from a draft) or flips it to failed.
              throw new Error(
                `Failed to insert recipient batch ${i + failedAt + 1}: ${recipientError.message}`
              );
            }
          }
        },
      });

      // Scheduled: the rows are in place, the cron takes it from here.
      if (sendAt) {
        setProgress(100);
        return { broadcastId: broadcast.id, scheduledFor: sendAt };
      }

      // ── Step 4: Hand delivery to the server ───────────────────────
      // The rows are frozen (params included), so the send itself is
      // exactly what the detail page's Resume runs: claim the delivery
      // lock, plan from the pending rows, fan out in `after()` at the
      // origin. This used to be a loop in this tab — a POST per 10
      // recipients plus one UPDATE per recipient, every one of them a
      // round trip through the tunnel, so 1 000 recipients took ~10
      // minutes with the tab pinned open. Server-side it is one call,
      // and closing the tab no longer abandons the campaign.
      setProgress(30);
      await deliverOnServer(
        supabase,
        broadcast.id,
        contacts.length,
        setProgress
      );

      return { broadcastId: broadcast.id, scheduledFor: null };
    } finally {
      mayReload();
      setIsProcessing(false);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress };
}
