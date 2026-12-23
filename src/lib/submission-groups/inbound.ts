/**
 * Submission-group traffic from the gateways' webhooks (Whapi, and OpenWA
 * since 476). The route extracts group messages once; those whose chat is a
 * submission group of the number the webhook SECRET resolved are recorded
 * through `sg_record_inbound`. 114's `persistGroupMessages` only knows
 * `whatsapp_groups`, so it counts these chats as unknown and nothing is
 * stored twice.
 *
 * Our own sends (fromMe) are never stored: a CRM send is already
 * recorded by `sg_send_begin`, and an echo must not come back as an
 * inbound row. The gateway echoes every send, so an echo settles a send whose
 * own settle never landed or said failed because the gateway's answer was
 * lost (`sg_reconcile_echo`, 267): the oldest own row of the group from
 * the last 15 minutes, pending or failed, with no WhatsApp id, not newer
 * than the echo, with exactly that prefixed text or caption (its own kind
 * of attachment first). Of two identical sends the echo may pick the
 * wrong one; `sg_settle_send`, whose id is the gateway's own answer,
 * corrects it. An echo without a text or caption is ignored.
 *
 * What a staff member sends from their own number (own-number.ts) comes in
 * here as anybody's message, under this gateway's id for it: it is stored
 * already, as the send it was, so it is skipped by WhatsApp's own key
 * (`hasCopyOf`). The send gets the id that key is in from the gateway's
 * answer. When that is lost the send stays pending until the own number
 * reports the message (`settleOwnNumberEcho`), or the cron gives it up.
 */
import { boundStoredText } from '@/lib/text/linear';
import type { GroupChannel, GroupInboundMessage } from '@/lib/groups/inbound';
import { hasGroupFile } from '@/lib/groups/inbound-media';
import { messageKey } from '@/lib/whatsapp/message-key';
import type { WhapiGroupEvent } from '@/lib/whatsapp/whapi-group-events';

import type {
  SenderKind,
  SubmissionGroup,
  SubmissionGroupStore,
  UnsettledSend,
} from './store';
import { forms } from './rules';

export type InboundStore = Pick<
  SubmissionGroupStore,
  | 'findByWaGroupId'
  | 'contactConsent'
  | 'recordInbound'
  | 'reconcileEcho'
  | 'inboundMessageId'
  | 'hasCopyOf'
  | 'unsettledSends'
>;

/**
 * A document or photo the customer sent into their submission group, to
 * be filed in their documents folder (migration 178). `groupMessageId`
 * is the new `submission_group_messages` row's id.
 */
export interface GroupCustomerDocument {
  accountId: string;
  contactId: string;
  groupId: string;
  groupMessageId: number;
  /** WhatsApp's message id (the mirror's fallback object name). */
  waMessageId: string;
  kind: 'document' | 'image';
  /** `{ id, link, mime_type, filename, file_size }` as the webhook carried it. */
  media: Record<string, unknown>;
  caption: string | null;
  /** ISO time WhatsApp stamped the message with. */
  sentAt: string;
}

/**
 * Takes one customer document; the caller isolates its failures. The
 * webhook's hook only collects it (synchronously) and files it after the
 * delivery's 1:1 messages.
 */
export type GroupCustomerDocumentHook = (doc: GroupCustomerDocument) => unknown;

/** A NEW text with a body the customer sent into their submission group (183's intake). */
export interface GroupCustomerText {
  accountId: string;
  groupId: string;
  waMessageId: string;
  body: string;
}

/**
 * The case SLA hook (module 018c): a NEW message from the customer is the
 * case's `customer_message` event. Best effort: a failure is logged, never
 * counted against the delivery (the message is stored; a redelivery would
 * be a duplicate and fire nothing).
 */
export interface CaseSlaHook {
  caseIdForGroup(groupId: string): Promise<string | null>;
  customerMessage(caseId: string): Promise<unknown>;
}

export interface InboundOutcome {
  recorded: number;
  /** Echoes of our own sends that settled an 'out' row. */
  reconciled: number;
  duplicates: number;
  failed: number;
}

/** The phone number (digits) behind a hidden id (`…@lid`), or null. Never throws. */
export type PhoneOf = (hiddenId: string) => Promise<string | null>;

/** `id` as phone digits when the gateway can tell the number it hides. */
async function shown(id: string, phoneOf: PhoneOf | undefined) {
  return id.endsWith('@lid') ? ((await phoneOf?.(id)) ?? id) : id;
}

/** `ownCopyOfGroupFile` bound to the number the message came in on. */
export type CopyMedia = (
  msg: GroupInboundMessage
) => Promise<Record<string, unknown> | null>;

/**
 * How long a message waits for its file's copy before the gateway's link
 * is recorded instead: the customer-document filing copy's budget
 * (`FILING_COPY_TIMEOUT_MS`).
 */
export const MEDIA_COPY_TIMEOUT_MS = 20_000;

/**
 * The media to record. Whapi's link stops working after about 30 days
 * (OpenWA has none), and nothing may update a submission-group row
 * afterwards (writes are `sg_*` RPCs only), so a file is copied into our
 * bucket BEFORE the write and the row, the SLA, document and intake hooks
 * all carry our link.
 * Whatever goes wrong with the copy (a throw, a rejection, a hang past
 * the budget, no copy) the message is recorded with the gateway's media.
 */
async function mediaToRecord(
  copyMedia: CopyMedia | undefined,
  m: GroupInboundMessage
): Promise<Record<string, unknown> | null> {
  if (!copyMedia || !hasGroupFile(m)) return m.media;
  // Swallowed before the race, so a copy still running after the timeout
  // has nobody left to reject to. The log names ids only.
  const copy = Promise.resolve()
    .then(() => copyMedia(m))
    .catch(() => {
      console.warn(`[submission-groups] media copy for inbound ${m.id} failed`);
      return null;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), MEDIA_COPY_TIMEOUT_MS);
  });
  try {
    return (await Promise.race([copy, timedOut])) ?? m.media;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Who wrote, from the sender's digits. A hidden number (`…@lid`) matches
 * nobody, so it is 'other'.
 */
export function senderKindOf(
  senderWaId: string | null,
  customerPhone: string | null,
  coordinatorPhone: string | null,
  /** 142: the bank's coordinators' numbers on the group. */
  coordinatorPhones: readonly string[] = []
): SenderKind {
  if (!senderWaId || senderWaId.includes('@')) return 'other';
  const sender = new Set(forms(senderWaId));
  const matches = (phone: string | null) =>
    forms(phone).some((f) => sender.has(f));
  if (matches(customerPhone)) return 'customer';
  if ([coordinatorPhone, ...coordinatorPhones].some(matches))
    return 'coordinator';
  return 'other';
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The waits for a send of the same words to get its id (`isOwnNumberCopy`). */
const COPY_WAITS_MS = [1_000, 2_000, 4_000];

/** Longer than a gateway call takes: an older send's id is not on its way. */
const COPY_WAITS_FOR_MS = 2 * 60_000;

/** Whether the message is of the send's kind and says what it does. */
function sameWords(
  send: UnsettledSend,
  m: Pick<GroupInboundMessage, 'type' | 'body'>
): boolean {
  return send.type === m.type && send.text === (m.body ?? '');
}

/**
 * Whether this is the copy of what a staff member sent from their own number.
 * It can get here before the send has its id: while one of the same words has
 * none, the copy waits a moment for it. Nothing is settled by the words alone,
 * which may as well be the customer's: without the id the message is recorded.
 */
async function isOwnNumberCopy(
  store: Pick<InboundStore, 'hasCopyOf' | 'unsettledSends'>,
  groupId: string,
  m: GroupInboundMessage,
  wait: (ms: number) => Promise<void>
): Promise<boolean> {
  if (!messageKey(m.id)) return false;
  if (await store.hasCopyOf(groupId, m.id)) return true;
  const since = Date.now() - COPY_WAITS_FOR_MS;
  const open = await store.unsettledSends(groupId);
  if (!open.some((s) => s.createdAt.getTime() > since && sameWords(s, m)))
    return false;
  for (const ms of COPY_WAITS_MS) {
    await wait(ms);
    if (await store.hasCopyOf(groupId, m.id)) return true;
  }
  return false;
}

/**
 * A group message a staff member's own number reports as its own: what they
 * sent from the CRM, or typed on the phone. It carries the id the send would
 * answer with, so it settles that send when the answer was lost: the person's
 * oldest pending one of the same kind and words, not written after the message
 * (267's second). True when a send was settled.
 */
export async function settleOwnNumberEcho(
  store: Pick<
    SubmissionGroupStore,
    'findByWaGroup' | 'hasCopyOf' | 'unsettledSends' | 'settleSend'
  >,
  from: { accountId: string; userId: string },
  raw: GroupInboundMessage
): Promise<boolean> {
  if (!raw.fromMe) return false;
  const group = await store.findByWaGroup(from.accountId, raw.waGroupId);
  if (!group) return false;
  // A send has this id already (the answer came, or this is told twice): it
  // must not go to another one of the same words, which `settleSend` would do.
  if (await store.hasCopyOf(group.id, raw.id, 'out')) return false;
  const m = { ...raw, body: boundStoredText(raw.body) };
  const until = Date.parse(m.sentAt) + 1_000;
  const send = (await store.unsettledSends(group.id)).find(
    (s) =>
      s.senderUserId === from.userId &&
      sameWords(s, m) &&
      !(s.createdAt.getTime() >= until)
  );
  return send ? store.settleSend(send.id, 'sent', m.id) : false;
}

/**
 * Record the inbound messages of this number's submission groups. Each
 * message is isolated: a failure is logged and counted, never thrown.
 */
export async function recordSubmissionGroupInbound(
  store: InboundStore,
  channel: Pick<GroupChannel, 'id' | 'accountId'>,
  messages: readonly GroupInboundMessage[],
  opts: {
    caseSla?: CaseSlaHook;
    customerDocument?: GroupCustomerDocumentHook;
    /** A NEW customer text with a body (183's intake); never changes the counts. */
    customerText?: (msg: GroupCustomerText) => unknown;
    /**
     * The file's media with our own durable link, or null to keep the
     * gateway's; asked before the write (see `mediaToRecord`).
     */
    copyMedia?: CopyMedia;
    /** Asked for a sender whose number is hidden: who wrote is told by it. */
    phoneOf?: PhoneOf;
    /** For tests. */
    wait?: (ms: number) => Promise<void>;
  } = {}
): Promise<InboundOutcome> {
  const out: InboundOutcome = {
    recorded: 0,
    reconciled: 0,
    duplicates: 0,
    failed: 0,
  };
  const groups = new Map<string, Promise<SubmissionGroup | null>>();
  const phones = new Map<string, Promise<string | null>>();
  const caseIds = new Map<string, Promise<string | null>>();
  for (const raw of messages) {
    const m = { ...raw, body: boundStoredText(raw.body) };
    // An echo without a text or caption cannot be matched to a send: ignored.
    if (m.fromMe && !m.body) continue;
    try {
      let lookup = groups.get(m.waGroupId);
      if (!lookup) {
        lookup = store.findByWaGroupId(
          channel.accountId,
          channel.id,
          m.waGroupId
        );
        groups.set(m.waGroupId, lookup);
      }
      const group = await lookup;
      if (!group) continue;
      if (m.fromMe) {
        if (await reconcileEcho(store, group.id, m)) out.reconciled++;
        continue;
      }
      if (await isOwnNumberCopy(store, group.id, m, opts.wait ?? sleep)) {
        out.duplicates++;
        continue;
      }
      const contactId = group.contactId;
      let phone = contactId ? phones.get(contactId) : Promise.resolve(null);
      if (!phone && contactId) {
        phone = store.contactConsent(contactId).then((c) => c.phone);
        phones.set(contactId, phone);
      }
      const senderWaId =
        m.senderWaId && (await shown(m.senderWaId, opts.phoneOf));
      const senderKind = senderKindOf(
        senderWaId,
        (await phone) ?? null,
        group.coordinatorPhone,
        group.coordinatorPhones
      );
      const media = await mediaToRecord(opts.copyMedia, m);
      // The copy takes up to MEDIA_COPY_TIMEOUT_MS, and a staff member's phone
      // may have brought the message meanwhile (own-phones.ts).
      if (
        opts.copyMedia &&
        hasGroupFile(m) &&
        (await store.hasCopyOf(group.id, m.id))
      ) {
        out.duplicates++;
        continue;
      }
      const recorded = await store.recordInbound({
        groupId: group.id,
        waMessageId: m.id,
        senderWaId,
        senderKind,
        type: m.type,
        body: m.body,
        media,
        waTimestamp: new Date(m.sentAt),
      });
      if (recorded) out.recorded++;
      else out.duplicates++;
      if (recorded && senderKind === 'customer' && opts.caseSla)
        await customerMessageSla(opts.caseSla, caseIds, group.id, m.id);
      // Only a NEW customer message files a document, so a redelivery
      // files nothing twice. Exactly 'document' or 'image': a sticker is
      // not a photo.
      if (
        recorded &&
        senderKind === 'customer' &&
        contactId &&
        media &&
        (m.type === 'document' || m.type === 'image') &&
        opts.customerDocument
      )
        await fileCustomerDocument(store, opts.customerDocument, {
          accountId: channel.accountId,
          contactId,
          groupId: group.id,
          waMessageId: m.id,
          kind: m.type,
          media,
          caption: m.body,
          sentAt: m.sentAt,
        });
      if (
        recorded &&
        senderKind === 'customer' &&
        m.type === 'text' &&
        m.body &&
        opts.customerText
      ) {
        try {
          await opts.customerText({
            accountId: channel.accountId,
            groupId: group.id,
            waMessageId: m.id,
            body: m.body,
          });
        } catch (error) {
          console.error(
            `[case-intake] text hook for inbound ${m.id} of group ${group.id} failed:`,
            error instanceof Error ? error.name : 'unknown error'
          );
        }
      }
    } catch (error) {
      out.failed++;
      console.error(
        `[submission-groups] inbound ${m.id} on channel ${channel.id} failed:`,
        error
      );
    }
  }
  return out;
}

export type MembershipStore = Pick<
  SubmissionGroupStore,
  'findByWaGroupId' | 'contactConsent' | 'noteCustomerMembership'
>;

/**
 * The customer being added to or leaving this number's submission groups
 * (174). Event ids are phone digits; a number that stays hidden (counted in
 * `unresolved`, or an `…@lid` that `phoneOf` does not know) matches nobody,
 * and absence is never inferred from it.
 * An add of a hidden number may be the customer joining, which is 'unsure' and
 * lifts a stale 'absent'; a remove of one may be the customer leaving, so a
 * 'joined' is asked about again ('left_unsure'). Each event is isolated. A failure is logged, never thrown: the cron reads the
 * group again, so this is no reason for a redelivery. Answers the failures.
 */
export async function recordSubmissionGroupMembership(
  store: MembershipStore,
  channel: Pick<GroupChannel, 'id' | 'accountId'> & { wabaId?: string | null },
  events: readonly WhapiGroupEvent[],
  /**
   * 219: a number other than the customer's and ours was added; a staff
   * member's saved number gets them access (sg_staff_number_joined).
   */
  staffNumberJoined?: (groupId: string, phone: string) => Promise<unknown>,
  phoneOf?: PhoneOf
): Promise<number> {
  let failed = 0;
  for (const e of events) {
    if (e.kind !== 'participants') continue;
    if (e.action !== 'add' && e.action !== 'remove') continue;
    try {
      const group = await store.findByWaGroupId(
        channel.accountId,
        channel.id,
        e.groupId
      );
      if (!group) continue;
      const phone = group.contactId
        ? (await store.contactConsent(group.contactId)).phone
        : null;
      const customer = new Set(forms(phone).filter(Boolean));
      const isCustomer = (id: string) =>
        !id.includes('@') && forms(id).some((f) => customer.has(f));
      const waIds: string[] = [];
      for (const id of e.waIds) waIds.push(await shown(id, phoneOf));
      if (e.action === 'add' && staffNumberJoined) {
        const ours = new Set(forms(channel.wabaId ?? '').filter(Boolean));
        for (const id of waIds) {
          if (id.includes('@') || isCustomer(id)) continue;
          if (forms(id).some((f) => ours.has(f))) continue;
          try {
            await staffNumberJoined(group.id, id);
          } catch (error) {
            console.error(
              `[submission-groups] staff number join on channel ${channel.id} failed:`,
              error instanceof Error ? error.message : 'unknown error'
            );
          }
        }
      }
      if (customer.size === 0) continue;
      const named = waIds.some(isCustomer);
      const hidden = e.unresolved > 0 || waIds.some((id) => id.includes('@'));
      if (named) {
        await store.noteCustomerMembership(
          group.id,
          e.action === 'add' ? 'joined' : 'absent'
        );
      } else if (e.action === 'add' && hidden) {
        await store.noteCustomerMembership(group.id, 'unsure');
      } else if (e.action === 'remove' && hidden) {
        await store.noteCustomerMembership(group.id, 'left_unsure');
      }
    } catch (error) {
      failed++;
      console.error(
        `[submission-groups] membership event on channel ${channel.id} failed:`,
        error instanceof Error ? error.message : 'unknown error'
      );
    }
  }
  return failed;
}

/**
 * Hands a customer's document to the filing hook; never throws, so it
 * never changes the delivery's counts. The log line names ids only: no
 * URL, file name or customer text.
 */
async function fileCustomerDocument(
  store: InboundStore,
  hook: GroupCustomerDocumentHook,
  doc: Omit<GroupCustomerDocument, 'groupMessageId'>
): Promise<void> {
  try {
    const groupMessageId = await store.inboundMessageId(
      doc.groupId,
      doc.waMessageId
    );
    if (groupMessageId === null) return;
    await hook({ ...doc, groupMessageId });
  } catch (error) {
    console.error(
      `[customer-docs] group document for inbound ${doc.waMessageId} of group ${doc.groupId} failed:`,
      error instanceof Error ? error.message : 'unknown error'
    );
  }
}

/** The customer_message SLA event on the group's case, if any; never throws. */
async function customerMessageSla(
  hook: CaseSlaHook,
  caseIds: Map<string, Promise<string | null>>,
  groupId: string,
  messageId: string
): Promise<void> {
  try {
    let lookup = caseIds.get(groupId);
    if (!lookup) {
      lookup = hook.caseIdForGroup(groupId);
      caseIds.set(groupId, lookup);
    }
    const caseId = await lookup;
    if (caseId) await hook.customerMessage(caseId);
  } catch (error) {
    console.error(
      `[submission-groups] case SLA for inbound ${messageId} of group ${groupId} failed:`,
      error instanceof Error ? error.message : 'unknown error'
    );
  }
}

/**
 * Settles the send this echo is of as sent (267): one still pending, or one
 * settled failed because the gateway's answer was lost. False when none is.
 */
export async function reconcileEcho(
  store: Pick<InboundStore, 'reconcileEcho'>,
  groupId: string,
  m: GroupInboundMessage
): Promise<boolean> {
  const at = Date.parse(m.sentAt);
  return store.reconcileEcho({
    groupId,
    waMessageId: m.id,
    type: m.type,
    text: m.body!,
    sentAt: Number.isFinite(at) ? new Date(at) : null,
  });
}
