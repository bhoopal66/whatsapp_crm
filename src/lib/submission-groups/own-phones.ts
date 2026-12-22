/**
 * Server-only. What people write in a submission's WhatsApp group while the
 * number that hosts it is disconnected. That number reports nothing then, but
 * staff in the group have their own numbers linked, and what those receive is
 * kept in the hidden copy of the group each of them has in `whatsapp_groups`
 * (299, 388). The page gets from there what it lacks, through the same door as
 * the hosting number's messages, so the case, the customer's documents and the
 * bells follow as always.
 *
 * Every phone has an id of its own for one message, and so has the hosting
 * number when its gateway hands the message over later; WhatsApp's key in them
 * is the same (message-key.ts). So messages are compared by that key, and
 * recorded under one id made of it, which the table takes once.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { chunk } from '@/lib/calendar/util';
import { isOwnStorageUrl } from '@/lib/customer-docs/filing-copy';
import type { GroupInboundMessage } from '@/lib/groups/inbound';
import { hasGroupFile } from '@/lib/groups/inbound-media';
import { readAllPages } from '@/lib/groups/paging';
import { messageKey } from '@/lib/whatsapp/message-key';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

import { recordSubmissionGroupInbound } from './inbound';
import { submissionInboundHooks } from './inbound-hooks';
import { SubmissionGroupStore } from './store';

const DAY_MS = 24 * 60 * 60_000;
/** A pass looks back to an hour before the number went down (it may have stopped hearing before that was noticed), and never further than a week. */
export const LOOK_BACK_MS = 7 * DAY_MS;
export const OVERLAP_MS = 60 * 60_000;
/** For so long after the number is back, passes still look at the time it was down. */
export const AFTER_MS = DAY_MS;
/** A file waits this long for our copy of it; then its message is recorded without one. */
export const FILE_WAIT_MS = 10 * 60_000;
/** The other phones in the group are about to report the message too, and one of them may know more of it: the sender's number, the file. */
export const SETTLE_MS = 3_000;

/** Ids per `.in()`: a longer list outgrows the URL. */
const IDS_PER_READ = 100;
/** The cron's pass looks at its clock between so many submissions, and so many messages of one. */
const GROUPS_PER_STEP = 20;
const MESSAGES_PER_STEP = 10;

interface PhoneNumber {
  id: string;
  account_id: string;
  status: string | null;
  /** 464: since when it is in this state; null when that was before 464. */
  status_changed_at: string | null;
  /** Its phone number. */
  waba_id: string | null;
}

interface Group {
  id: string;
  account_id: string;
  channel_id: string;
  wa_group_id: string;
}

/** One phone's copy of a message, as `whatsapp_group_messages` keeps it. */
interface Copy {
  id: string;
  group_id: string;
  direction: 'in' | 'out';
  sender_wa_id: string | null;
  type: string;
  body: string | null;
  media: Record<string, unknown> | null;
  status: string | null;
  /** WhatsApp's own time. */
  created_at: string;
  received_at: string | null;
}

type PhoneCopy = Copy & { phone: PhoneNumber };
type Numbers = ReadonlyMap<string, PhoneNumber>;
type Answer = PromiseLike<{
  data: unknown;
  error: { message: string } | null;
}>;

async function rows<T>(table: string, query: Answer): Promise<T[]> {
  const { data, error } = await query;
  if (error) throw new Error(`${table}: ${error.message}`);
  return (data ?? []) as T[];
}

/** Every row for a list of ids of any length, as many answers as it takes. */
async function rowsFor<T>(
  table: string,
  ids: readonly string[],
  query: (ids: string[], from: number, to: number) => Answer
): Promise<T[]> {
  const out: T[] = [];
  for (const some of chunk(ids, IDS_PER_READ))
    out.push(
      ...(await readAllPages((from, to) =>
        rows<T>(table, query(some, from, to))
      ))
    );
  return out;
}

async function readNumbers(
  db: SupabaseClient,
  accountId?: string
): Promise<Numbers> {
  let query = db
    .from('whatsapp_config')
    .select('id, account_id, status, status_changed_at, waba_id')
    .eq('automation_only', false);
  if (accountId) query = query.eq('account_id', accountId);
  const numbers = await rows<PhoneNumber>('whatsapp_config', query);
  return new Map(numbers.map((n) => [n.id, n]));
}

/**
 * Submissions whose WhatsApp group is still open: the running ones, and an
 * ended one until its group is closed (267 rings its people all the same). Not
 * one whose customer was deleted from the CRM: a phone's copy of the group may
 * hold what they wrote, and it stays out.
 */
const openGroups = (db: SupabaseClient) =>
  db
    .from('submission_groups')
    .select('id, account_id, channel_id, wa_group_id')
    .eq('wa_mode', 'group')
    .is('wa_closed_at', null)
    .not('contact_id', 'is', null);

const phoneOf = (n: PhoneNumber | undefined) =>
  normalizePhone(n?.waba_id ?? '') || null;

/**
 * The time a number heard nothing: until now, or until it came back (when it
 * went down is not kept then). Null: it works, and has for a day.
 */
function deaf(
  host: PhoneNumber | undefined,
  now: number
): { from: number; until: number } | null {
  if (!host) return null;
  const changed = Date.parse(host.status_changed_at ?? '');
  const earliest = now - LOOK_BACK_MS;
  if (!isNumberDown(host))
    return changed > now - AFTER_MS ? { from: earliest, until: changed } : null;
  return {
    from: Number.isNaN(changed)
      ? earliest
      : Math.max(earliest, changed - OVERLAP_MS),
    until: Infinity,
  };
}

/** The groups as the account's other numbers have them, by the id of each copy in `whatsapp_groups`. */
async function phoneCopies(
  db: SupabaseClient,
  groups: readonly Group[],
  numbers: Numbers
): Promise<Map<string, { group: Group; phone: PhoneNumber }>> {
  const at = (g: { account_id: string; wa_group_id: string }) =>
    `${g.account_id} ${g.wa_group_id}`;
  const byWaGroup = new Map(groups.map((g) => [at(g), g]));
  const out = new Map<string, { group: Group; phone: PhoneNumber }>();
  for (const c of await rowsFor<
    Omit<Group, 'channel_id'> & {
      channel_id: string | null;
    }
  >(
    'whatsapp_groups',
    groups.map((g) => g.wa_group_id),
    (ids, from, to) =>
      db
        .from('whatsapp_groups')
        .select('id, account_id, channel_id, wa_group_id')
        .in('wa_group_id', ids)
        .order('id')
        .range(from, to)
  )) {
    const group = byWaGroup.get(at(c));
    const phone = numbers.get(c.channel_id ?? '');
    if (!group || !phone || phone.id === group.channel_id) continue;
    if (phone.account_id === group.account_id) out.set(c.id, { group, phone });
  }
  return out;
}

/** WhatsApp's keys of what the submissions' pages have since `from`, as `<submission> <key>`. */
async function keysOnPages(
  db: SupabaseClient,
  groups: readonly Group[],
  from: number
): Promise<Set<string>> {
  const page = await rowsFor<{ group_id: string; wa_message_id: string }>(
    'submission_group_messages',
    groups.map((g) => g.id),
    (ids, first, last) =>
      db
        .from('submission_group_messages')
        .select('group_id, wa_message_id')
        .in('group_id', ids)
        .gte('created_at', new Date(from).toISOString())
        .not('wa_message_id', 'is', null)
        .order('created_at')
        .order('id')
        .range(first, last)
  );
  return new Set(
    page.map((m) => `${m.group_id} ${messageKey(m.wa_message_id)}`)
  );
}

/** What the phones have of each message the pages lack: by submission, then by WhatsApp's key. */
async function missingCopies(
  db: SupabaseClient,
  groups: readonly Group[],
  numbers: Numbers,
  now: number
): Promise<Map<string, Map<string, PhoneCopy[]>>> {
  const out = new Map<string, Map<string, PhoneCopy[]>>();
  const copies = await phoneCopies(db, groups, numbers);
  if (copies.size === 0) return out;

  const windowOf = (g: Group) => deaf(numbers.get(g.channel_id), now);
  const earliest = Math.min(...groups.map((g) => windowOf(g)?.from ?? now));
  const heard = await rowsFor<{
    id: string;
    group_id: string;
    wa_message_id: string;
    created_at: string;
  }>('whatsapp_group_messages', [...copies.keys()], (ids, from, to) =>
    db
      .from('whatsapp_group_messages')
      .select('id, group_id, wa_message_id, created_at')
      .in('group_id', ids)
      .gte('created_at', new Date(earliest).toISOString())
      .order('created_at')
      .order('id')
      .range(from, to)
  );
  if (heard.length === 0) return out;

  // A page's row is as old as its message, or younger.
  const onPage = await keysOnPages(db, groups, earliest - OVERLAP_MS);
  const lacking = new Map<string, string>();
  for (const m of heard) {
    const { group } = copies.get(m.group_id)!;
    const window = windowOf(group);
    const sent = Date.parse(m.created_at);
    if (!window || sent < window.from || sent >= window.until) continue;
    const key = messageKey(m.wa_message_id);
    if (key && !onPage.has(`${group.id} ${key}`)) lacking.set(m.id, key);
  }
  for (const c of await rowsFor<Copy>(
    'whatsapp_group_messages',
    [...lacking.keys()],
    (ids, from, to) =>
      db
        .from('whatsapp_group_messages')
        .select(
          'id, group_id, direction, sender_wa_id, type, body, media, status, created_at, received_at'
        )
        .in('id', ids)
        .order('id')
        .range(from, to)
  )) {
    const { group, phone } = copies.get(c.group_id)!;
    const key = lacking.get(c.id)!;
    const byKey = out.get(group.id) ?? new Map<string, PhoneCopy[]>();
    byKey.set(key, [...(byKey.get(key) ?? []), { ...c, phone }]);
    out.set(group.id, byKey);
  }
  return out;
}

/**
 * The message, out of the phones' copies of it. Null: nothing to record, or not
 * yet (it was heard a moment ago, or our copy of its file is still being made):
 * a recorded message is never corrected.
 */
function messageOf(
  group: Group,
  key: string,
  all: readonly PhoneCopy[],
  hostPhone: string | null,
  now: number
): GroupInboundMessage | null {
  // One without a text or a file was erased (222), or never went out.
  const copies = all.filter(
    (c) =>
      (c.body !== null || c.media !== null) &&
      c.status !== 'pending' &&
      c.status !== 'failed'
  );
  if (copies.length === 0) return null;
  const heardFor =
    now -
    Math.min(...copies.map((c) => Date.parse(c.received_at ?? c.created_at)));
  if (heardFor < SETTLE_MS) return null;

  // The phone that wrote it knows its number; another may only have a hidden one.
  const writer = copies.find((c) => c.direction === 'out');
  const senders = copies.flatMap((c) => c.sender_wa_id ?? []);
  const senderWaId =
    (writer && phoneOf(writer.phone)) ??
    senders.find((s) => !s.includes('@')) ??
    senders[0] ??
    null;
  // What is typed on the hosting phone itself is not shown (inbound.ts). It is
  // when every phone hides its number: as written by somebody unknown.
  if (hostPhone !== null && senderWaId === hostPhone) return null;

  const isCopied = (c: Copy) =>
    typeof c.media?.link === 'string' &&
    isOwnStorageUrl(c.media.link, group.account_id);
  const best = copies.find(isCopied) ?? copies[0];
  const message: GroupInboundMessage = {
    id: `false_${group.wa_group_id}_${key}`,
    waGroupId: group.wa_group_id,
    fromMe: false,
    senderWaId,
    senderName: null,
    type: best.type,
    body: best.body,
    media: best.media,
    sentAt: new Date(best.created_at).toISOString(),
  };
  return hasGroupFile(message) && !isCopied(best) && heardFor < FILE_WAIT_MS
    ? null
    : message;
}

/**
 * A submission as it is when its messages are recorded: since the pass began its
 * customer may have been deleted from the CRM, or its WhatsApp group closed.
 */
class OpenGroupStore extends SubmissionGroupStore {
  async findByWaGroupId(
    ...at: Parameters<SubmissionGroupStore['findByWaGroupId']>
  ) {
    const group = await super.findByWaGroupId(...at);
    return group?.contactId && !group.waClosedAt ? group : null;
  }
}

/** Records what these submissions' pages lack, oldest first; answers how many messages. */
async function recordMissing(
  db: SupabaseClient,
  groups: readonly Group[],
  numbers: Numbers,
  now: number,
  spent: () => boolean = () => false
): Promise<number> {
  const missing = await missingCopies(db, groups, numbers, now);
  if (missing.size === 0) return 0;
  const store = new OpenGroupStore(db);
  const after = submissionInboundHooks(db, {
    channel: () => {
      throw new Error('no copy of the file');
    },
    // It writes to the customer, and what the CRM writes by itself goes out
    // from the hosting number.
    intake: false,
  });
  let recorded = 0;
  try {
    for (const group of groups) {
      const hostPhone = phoneOf(numbers.get(group.channel_id));
      const messages = [...(missing.get(group.id) ?? [])]
        .flatMap(
          ([key, copies]) => messageOf(group, key, copies, hostPhone, now) ?? []
        )
        .sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt));
      for (const some of chunk(messages, MESSAGES_PER_STEP)) {
        if (spent()) return recorded;
        const out = await recordSubmissionGroupInbound(
          store,
          { id: group.channel_id, accountId: group.account_id },
          some,
          after.hooks
        );
        recorded += out.recorded;
      }
    }
  } finally {
    await after.run();
  }
  return recorded;
}

/**
 * The cron's pass over every group whose number is down, or was until lately:
 * what the phones heard before that was noticed, what a pass on arrival missed,
 * and files copied late.
 */
export async function sweepOwnPhones(
  db: SupabaseClient,
  spent: () => boolean = () => false,
  now = Date.now()
): Promise<number> {
  const numbers = await readNumbers(db);
  const hosts = [...numbers.values()].filter((n) => deaf(n, now));
  const groups = await rowsFor<Group>(
    'submission_groups',
    hosts.map((n) => n.id),
    (ids, from, to) =>
      openGroups(db)
        .in('channel_id', ids)
        .not('wa_group_id', 'is', null)
        .order('id')
        .range(from, to)
  );
  let recorded = 0;
  for (const some of chunk(groups, GROUPS_PER_STEP)) {
    if (spent()) break;
    recorded += await recordMissing(db, some, numbers, now, spent);
  }
  return recorded;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The groups a pass is at work for, and whether a phone reported something since it began to wait. */
const passes = new Map<string, boolean>();

/**
 * A staff member's phone reported a message of this WhatsApp group: when it is a
 * submission's and its own number is down, the page gets the message. Never
 * throws; the cron looks again within minutes.
 */
export async function recordFromOwnPhone(
  db: SupabaseClient,
  from: { accountId: string; waGroupId: string },
  wait: (ms: number) => Promise<void> = sleep
): Promise<void> {
  try {
    const [group] = await rows<Group>(
      'submission_groups',
      openGroups(db)
        .eq('account_id', from.accountId)
        .eq('wa_group_id', from.waGroupId)
        .not('channel_id', 'is', null)
        .limit(1)
    );
    if (!group) return;
    const readNow = () => readNumbers(db, from.accountId);
    const host = (await readNow()).get(group.channel_id);
    if (!host || !isNumberDown(host)) return;
    // The pass at work goes once more: this one may be too fresh for it.
    if (passes.has(group.id)) {
      passes.set(group.id, true);
      return;
    }
    try {
      do {
        passes.set(group.id, false);
        await wait(SETTLE_MS);
        await recordMissing(db, [group], await readNow(), Date.now());
      } while (passes.get(group.id));
    } finally {
      passes.delete(group.id);
    }
  } catch (err) {
    console.error(
      '[submission-groups] a message a staff phone reported was not recorded:',
      err instanceof Error ? err.message : 'unknown error'
    );
  }
}
