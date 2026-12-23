/**
 * The messages customers wrote while a number was down (migration 471): once
 * it is linked again they are read from its gateway (missed-read.ts) and go
 * through the durable inbound queue like any other message, oldest first.
 *
 * One number a run, from the automations cron. WhatsApp hands a phone that is
 * linked again its backlog bit by bit, so a number is read four times: a
 * minute after it is back, then a quarter of an hour, an hour and six hours
 * later. A run out of time goes on at the next tick (`resume`), and one the
 * OpenWA gateway refuses for its request limit (1,000 chats an hour, for all
 * numbers together) when the gateway says so.
 *
 * What has no file at the first reading waits for the second. Nothing is read
 * when another phone is linked now than before the number went down (a blocked
 * number is often replaced that way): its chats are nobody's missed messages. A message written over an hour before gets no
 * automatic answer (late-message.ts), so a backlog of hundreds sends nothing.
 *
 * What a gateway holds of that time is WhatsApp's to decide: what it never
 * handed over stays on the phone.
 *
 * Logs carry our row ids only.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { findExistingContact } from '@/lib/contacts/dedupe';
import { supabaseAdmin } from '@/lib/flows/admin-client';

import { sendAlert, shortName, type ChannelAlert } from './channel-health';
import type { WhatsAppChannel } from './channels';
import { awaitLater, runRecordedEvent } from './inbound-delivery';
import { inboundChannel, type InboundConfigRow } from './inbound-events';
import {
  chatsToRead,
  holdsOneOf,
  knownKey,
  missedInChat,
  missedOnWhapi,
  type MissedInChat,
  type MissedJob,
  type MissedMessage,
} from './missed-read';
import { OpenWAError } from './openwa-api';
import { storeLinkedPhone } from './openwa-number';
import { mayRecordFor } from './personal-owner';
import { probeChannel } from './provider';
import { recordInboundEvents } from './webhook-inbox';
import { listMessages } from './whapi-api';

const MINUTE_MS = 60_000;

/** From one reading of a number to the next; after the last one it is done. */
export const PASS_GAPS_MS = [15 * MINUTE_MS, 60 * MINUTE_MS, 360 * MINUTE_MS];
/** After a failure: five minutes, then ten, up to an hour. */
export const RETRY_MS = 5 * MINUTE_MS;
/** Some fourteen hours of trying. */
export const GIVE_UP_AFTER = 20;
/** No chat or page is begun after this, but the first of a run always is. */
export const BUDGET_MS = 45_000;
/**
 * What a chat or page brought is filed for at least this long, however long
 * the read took: a run that dropped it would only read it again.
 */
export const FILING_MS = 30_000;

/** What was written in the last minute is still on its way by itself. */
const FRESH_MS = MINUTE_MS;
const BATCH = 10;
const WHAPI_PAGE = 200;
/** An end for a gateway that answers every offset with the same messages. */
const WHAPI_MAX = 50_000;
/** The gateway also carries the live messages. */
const CHAT_PAUSE_MS = 1_000;
/** So many chats failing one after the other: it is the gateway, not a chat. */
const FAILED_CHATS = 3;

type Outcome = 'done' | 'other_phone' | 'gave_up';

/** Where a reading stopped for lack of time, and the time it reads up to. */
interface Resume {
  to: number;
  /** Whapi: how many of the messages of that time are behind us. */
  offset?: number;
  /** OpenWA: the chats still to read, and how many could not be, or not all. */
  chats?: string[];
  skipped?: number;
}

interface OutageRow {
  id: string;
  config_id: string;
  phone: string | null;
  read_from: string;
  passes: number;
  lease_until: string;
  resume: Resume | null;
  failures: number;
  messages: number;
  group_messages: number;
  without_file: number;
  told_at: string | null;
}

export interface MissedResult {
  configId: string;
  messages: number;
  groupMessages: number;
  outcome: Outcome | null;
  error: string | null;
}

/** A failure whose words are ours: stored and logged. Any other gives its code only. */
class MissedError extends Error {}

function reasonOf(error: unknown): string {
  if (error instanceof MissedError) return error.message;
  const e = error as {
    code?: unknown;
    status?: unknown;
    name?: unknown;
  } | null;
  return String(e?.code ?? e?.status ?? e?.name ?? 'unknown').slice(0, 60);
}

const digits = (phone: string | null): string =>
  (phone ?? '').replace(/\D/g, '');

/** The bell for owners and admins, or for the holder of a personal number. Pure. */
export function missedAlert(
  name: string,
  found: {
    messages: number;
    groupMessages: number;
    /** Of these, how many had a file that could not be had. */
    withoutFile: number;
    /** Something of that time could not be read. */
    incomplete: boolean;
    otherPhone: boolean;
  }
): ChannelAlert | null {
  const type = 'channel_reconnected';
  const count = found.messages + found.groupMessages;
  if (count > 0) {
    return {
      type,
      title: `WhatsApp number ${name}: ${count} missed ${count === 1 ? 'message' : 'messages'} came in`,
      body:
        `Written while the number was down: ${found.messages} in customers’ ` +
        `chats, ${found.groupMessages} in groups. Each one stands in its chat ` +
        'at the time it was written. Nothing was answered automatically, so ' +
        'please go through the chats that wait.' +
        (found.withoutFile > 0
          ? ` ${found.withoutFile} came without ${found.withoutFile === 1 ? 'its file' : 'their files'}: ` +
            'look on the phone, or ask the customer to send it again.'
          : '') +
        (found.incomplete
          ? ' Not everything could be read: check the phone’s WhatsApp too.'
          : ''),
    };
  }
  if (found.otherPhone) {
    return {
      type,
      title: `WhatsApp number ${name}: missed messages were not fetched`,
      body:
        'Another phone number is linked now than before it went down, so its ' +
        'chats were not read. What customers wrote meanwhile is on the ' +
        'earlier number: check the WhatsApp of that phone.',
    };
  }
  if (found.incomplete) {
    return {
      type,
      title: `WhatsApp number ${name}: missed messages could not be fetched`,
      body:
        'The gateway did not hand over what customers wrote while the number ' +
        'was down. Check the phone’s WhatsApp for chats since then.',
    };
  }
  return null;
}

const isThrottled = (err: unknown): err is OpenWAError =>
  err instanceof OpenWAError && err.isThrottled;

export interface MissedOptions {
  /** For tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Work one number that is due; null when none is. Throws only when nothing could be claimed or saved. */
export async function runMissedMessages(
  db: SupabaseClient = supabaseAdmin(),
  opts: MissedOptions = {}
): Promise<MissedResult | null> {
  const now = opts.now ?? Date.now;
  const { data, error } = await db.rpc('whatsapp_outage_claim');
  if (error) throw new Error(`outage claim: ${reasonOf(error)}`);
  const outage = ((data ?? []) as OutageRow[])[0];
  if (!outage) return null;

  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('id', outage.config_id)
    .maybeSingle();
  if (configError) throw new Error(`number: ${reasonOf(configError)}`);
  // Removed since the claim, and its row here with it.
  if (!config) return null;

  const run = new Run(db, outage, config, {
    now,
    sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    deadline: now() + BUDGET_MS,
  });
  let outcome: Outcome | null = null;
  let failed: string | null = null;
  /** How long the gateway takes no more requests. No failure of the number. */
  let refusedMs: number | null = null;
  try {
    outcome = await run.work();
  } catch (err) {
    if (isThrottled(err)) {
      refusedMs = (err.retryAfterSeconds ?? 0) * 1000 || RETRY_MS;
      console.log(
        `[missed-messages] ${outage.config_id}: goes on in ${Math.ceil(refusedMs / MINUTE_MS)} min (the gateway's request limit)`
      );
    } else {
      failed = reasonOf(err);
      console.warn(`[missed-messages] ${outage.config_id}: ${failed}`);
    }
  }

  const passes = outage.passes + (run.passDone ? 1 : 0);
  const failures = failed
    ? outage.failures + 1
    : refusedMs === null
      ? 0
      : outage.failures;
  if (failures >= GIVE_UP_AFTER) outcome = 'gave_up';
  if (run.passDone && passes > PASS_GAPS_MS.length) outcome = 'done';
  const found = {
    messages: outage.messages + run.messages,
    groupMessages: outage.group_messages + run.groupMessages,
    withoutFile: outage.without_file + run.withoutFile,
  };
  const skipped = run.passDone ? (run.resume?.skipped ?? 0) : 0;
  // One bell: when the second reading is through, which finds what WhatsApp
  // was still handing over at the first, or at the end. Another only when we
  // give up after it.
  const tell =
    outcome === 'gave_up' ||
    (!outage.told_at &&
      (outcome !== null ||
        (run.passDone &&
          passes >= 2 &&
          found.messages + found.groupMessages > 0)));
  const alert =
    run.channel && tell
      ? missedAlert(shortName(run.channel), {
          ...found,
          incomplete: outcome === 'gave_up' || skipped > 0,
          otherPhone: outcome === 'other_phone',
        })
      : null;
  const at = (ms: number) => new Date(now() + ms).toISOString();
  const { data: saved, error: saveError } = await db
    .from('whatsapp_outages')
    .update({
      passes,
      failures,
      last_error:
        failed ?? (skipped > 0 ? `chats not fully read: ${skipped}` : null),
      ...(run.phone ? { phone: run.phone } : {}),
      messages: found.messages,
      group_messages: found.groupMessages,
      without_file: found.withoutFile,
      resume: outcome || run.passDone ? null : run.resume,
      lease_until: null,
      next_pass_at: failed
        ? at(Math.min(failures, 12) * RETRY_MS)
        : at(refusedMs ?? (run.passDone ? (PASS_GAPS_MS[passes - 1] ?? 0) : 0)),
      ...(alert ? { told_at: at(0) } : {}),
      ...(outcome ? { outcome, finished_at: at(0) } : {}),
    })
    .eq('id', outage.id)
    // Not when the number went down again meanwhile: the row begins anew.
    .eq('lease_until', outage.lease_until)
    .select('id');
  if (saveError) throw new Error(`outage: ${reasonOf(saveError)}`);
  if (alert && run.channel && saved?.length) {
    await sendAlert(db, run.channel, alert);
  }
  return {
    configId: outage.config_id,
    messages: run.messages,
    groupMessages: run.groupMessages,
    outcome,
    error: failed,
  };
}

class Run {
  messages = 0;
  groupMessages = 0;
  withoutFile = 0;
  /** Everything that went through, with what the CRM turned out to have. */
  private worked = 0;
  passDone = false;
  resume: Resume | null;
  channel: WhatsAppChannel | null = null;
  /** The linked phone, once it is known to be the one it was. */
  phone: string | null = null;
  private erasedAt = -Infinity;
  /** When the contact of a phone was made; Infinity without one. */
  private readonly contactSince = new Map<string, number>();

  constructor(
    private readonly db: SupabaseClient,
    private readonly outage: OutageRow,
    private readonly config: InboundConfigRow,
    private readonly clock: {
      now: () => number;
      sleep: (ms: number) => Promise<void>;
      deadline: number;
    }
  ) {
    this.resume = outage.resume;
  }

  private late(): boolean {
    return this.clock.now() >= this.clock.deadline;
  }

  private filingEnds(): number {
    return Math.max(this.clock.deadline, this.clock.now() + FILING_MS);
  }

  /** An outcome when nothing is to be read any more. */
  async work(): Promise<Outcome | null> {
    const { db, config, outage } = this;
    // The holder of a personal number left: nothing more is read of it.
    if (!(await mayRecordFor(db, config))) return 'done';
    const channel = inboundChannel(config.provider, config);
    this.channel = channel;

    const probe = await probeChannel(channel);
    const phone = digits(probe?.phone ?? null);
    if (!probe?.authorized || !phone) {
      throw new MissedError('the number is not linked');
    }
    // Or its next outage would be taken for this earlier phone's. A Whapi
    // number is kept up to date by the five-minute check.
    if (channel.provider === 'openwa') {
      await storeLinkedPhone(db, channel, phone);
    }
    if (outage.phone !== null && phone !== outage.phone) return 'other_phone';

    const { data, error } = await db.rpc('whatsapp_outage_known', {
      p_outage: outage.id,
    });
    if (error) throw error;
    const known = data as {
      messages: string[];
      group_messages: string[];
      groups: string[];
      erased_at: string | null;
      /** Only while it is not known whose phone it was. */
      before: string[] | null;
    };
    if (outage.phone === null) {
      // It never got a message: nothing says what it missed, or whose.
      if (!known.before?.length) return 'done';
      if (!(await holdsOneOf(channel, known.before))) {
        throw new MissedError('not known to be the phone it was');
      }
    }
    this.phone = phone;
    if (known.erased_at) this.erasedAt = Date.parse(known.erased_at);
    this.resume ??= { to: this.clock.now() - FRESH_MS };
    const job: MissedJob = {
      channel,
      fromMs: Date.parse(outage.read_from),
      toMs: this.resume.to,
      messages: new Set(known.messages.map(knownKey)),
      groupMessages: new Set(known.group_messages.map(knownKey)),
      groups: new Set(known.groups),
      filesMayWait: outage.passes === 0,
    };
    switch (channel.provider) {
      case 'whapi':
        this.passDone = await this.readWhapi(job, this.resume);
        break;
      case 'openwa':
        this.passDone = await this.readOpenWA(job, this.resume);
        break;
      case 'meta':
        // Meta hands nothing back: 471 opens no row for it.
        return 'done';
      default: {
        const unknown: never = channel.provider;
        throw new MissedError(`unknown provider ${String(unknown)}`);
      }
    }
    return null;
  }

  /** True when everything up to `resume.to` was read. */
  private async readWhapi(job: MissedJob, resume: Resume): Promise<boolean> {
    resume.offset ??= 0;
    for (let page = 0; ; page++) {
      if (page > 0 && this.late()) return false;
      const messages = await listMessages({
        token: job.channel.accessToken,
        timeFrom: Math.floor(job.fromMs / 1000),
        timeTo: Math.floor(job.toMs / 1000),
        count: WHAPI_PAGE,
        offset: resume.offset,
      });
      const until = this.filingEnds();
      for (let i = 0; i < messages.length; i += BATCH) {
        if (this.clock.now() >= until) return false;
        const items = messages.slice(i, i + BATCH);
        await this.file(missedOnWhapi(job, items));
        resume.offset += items.length;
      }
      if (messages.length === 0 || resume.offset >= WHAPI_MAX) return true;
    }
  }

  private async readOpenWA(job: MissedJob, resume: Resume): Promise<boolean> {
    resume.chats ??= await chatsToRead(job);
    let failedChats = 0;
    for (let read = 0; resume.chats.length > 0; read++) {
      if (read > 0 && this.late()) return false;
      const [chatId] = resume.chats;
      let chat: MissedInChat = { messages: [], whole: false };
      try {
        chat = await missedInChat(job, chatId, this.db.storage);
        failedChats = 0;
      } catch (err) {
        // Every other chat would be refused too; this one stays first.
        if (isThrottled(err)) throw err;
        console.warn(
          `[missed-messages] ${job.channel.id}: a chat could not be read (${reasonOf(err)})`
        );
        if (++failedChats >= FAILED_CHATS) throw err;
      }
      const until = this.filingEnds();
      const before = this.worked;
      let filedAll = true;
      for (let i = 0; i < chat.messages.length && filedAll; i += BATCH) {
        if (this.clock.now() < until) {
          await this.file(chat.messages.slice(i, i + BATCH));
        } else filedAll = false;
      }
      // The chat stays first in the list; what is filed is known then. Not
      // one that got nowhere: it would hold up the others for ever.
      if (!filedAll && this.worked > before) return false;
      resume.chats.shift();
      // Its turn comes again at the next reading.
      if (!filedAll || !chat.whole) resume.skipped = (resume.skipped ?? 0) + 1;
      await this.clock.sleep(CHAT_PAUSE_MS);
    }
    return true;
  }

  /** Into the queue, then worked one by one, as a delivery's are. */
  private async file(batch: readonly MissedMessage[]): Promise<void> {
    const events = [];
    const fileless = new Set<unknown>();
    for (const m of batch) {
      if (!(await this.mayFile(m))) continue;
      events.push(m.event);
      if (m.withoutFile) fileless.add(m.event);
    }
    const recorded = await recordInboundEvents(events, this.db);
    if (recorded.status !== 'recorded') {
      throw new MissedError('the inbound queue took nothing');
    }
    const later: Promise<unknown>[] = [];
    for (const r of recorded.events) {
      // Delivered by the gateway itself meanwhile, or at an earlier reading.
      if (r.state === 'busy' || r.state === 'done') continue;
      const { done, known } = await runRecordedEvent(r, this.config, later);
      if (!done) continue;
      this.worked++;
      // `whatsapp_outage_known` did not list it, but it was never missed.
      if (known) continue;
      if (r.event.kind === 'group_message') this.groupMessages++;
      else this.messages++;
      if (fileless.has(r.event)) this.withoutFile++;
    }
    await awaitLater(later);
  }

  /**
   * Somebody was erased (222) since the number went down: what a person
   * without a contact from before that wrote until then may be theirs, and
   * stays out. A newer contact says nothing: they may have written again.
   */
  private async mayFile({ atMs, phone }: MissedMessage): Promise<boolean> {
    if (atMs >= this.erasedAt) return true;
    if (!phone) return false;
    let since = this.contactSince.get(phone);
    if (since === undefined) {
      const { account_id: accountId } = this.config;
      const contact = await findExistingContact(this.db, accountId, phone);
      since = contact ? Date.parse(String(contact.created_at)) : Infinity;
      this.contactSince.set(phone, since);
    }
    return since < this.erasedAt;
  }
}
