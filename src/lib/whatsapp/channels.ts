// ============================================================
// Channel resolution — which WhatsApp number sends this?
//
// Before migration 046 the answer was always "the one row in
// whatsapp_config". An account can now hold several: any number of
// Whapi channels (real WhatsApp accounts paired to the gateway as
// linked devices — migration 060) and one Meta Cloud API number. They
// are necessarily DIFFERENT phone numbers — registering a number on the
// Cloud API deregisters it from the WhatsApp app, so no number can be
// on both at once.
//
// Since 060 `provider` no longer identifies a number, so every rule
// below that used to match on it prefers an exact channel id first:
// `messages.channel_id` for what the customer wrote to, and
// `conversations.channel_id` for which number a thread is on. A number
// can also be allocated to specific members; their new chats start
// from it (`pickChannelForUser`).
//
// Everything that sends asks this module which channel to use, and
// gets back decrypted, ready-to-use credentials. Callers should never
// read `whatsapp_config` or call `decrypt` themselves; that is how the
// old single-channel assumption spread to a dozen files in the first
// place.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { withChannelSecrets } from '@/lib/whatsapp/channel-secrets';
import { decrypt } from '@/lib/whatsapp/encryption';
import { loadNumberLoads } from '@/lib/whatsapp/number-load';
import { sharedStart, type NumberLoads } from '@/lib/whatsapp/spread';
import {
  isNumberDown,
  isSameKindOfNumber,
  phoneToStartFrom,
  standInFor,
} from '@/lib/whatsapp/stand-in';

export type WhatsAppProvider = 'whapi' | 'meta' | 'openwa';

/**
 * A number paired to a phone (linked device), as opposed to the Cloud
 * API: Whapi and OpenWA. Such a number has no 24-hour window, renders
 * templates locally, and can be restricted by WhatsApp for automation.
 * Use this where code means "not the Cloud API"; keep
 * `provider === 'whapi'` where it means Whapi's own API (Safety Meter,
 * Whapi groups, panel.whapi.cloud wording, Compass's Whapi-only rule).
 */
export function isLinkedDeviceProvider(provider: WhatsAppProvider): boolean {
  return provider === 'whapi' || provider === 'openwa';
}

/**
 * Whether a menu (`send_buttons` / `send_list`) goes out as numbered
 * text on this provider, so the customer answers by typing. Whapi is a
 * linked device too but sends real buttons and lists, hence this is not
 * `isLinkedDeviceProvider`.
 */
export function sendsMenusAsText(provider: WhatsAppProvider): boolean {
  switch (provider) {
    case 'openwa':
      return true;
    case 'whapi':
    case 'meta':
      return false;
    default: {
      const unreachable: never = provider;
      return unreachable;
    }
  }
}

const PROVIDER_LABELS: Record<WhatsAppProvider, string> = {
  whapi: 'Whapi',
  meta: 'Cloud API',
  openwa: 'OpenWA',
};

/**
 * The surfaces an admin can route independently. Mirrors the CHECK
 * constraint on `whatsapp_routes.surface` (migration 046) — change one,
 * change both.
 */
export const ROUTING_SURFACES = [
  'inbox',
  'broadcast',
  'automation',
  'flow',
  'ai_reply',
  'api',
] as const;

export type RoutingSurface = (typeof ROUTING_SURFACES)[number];

export function isRoutingSurface(value: string): value is RoutingSurface {
  return (ROUTING_SURFACES as readonly string[]).includes(value);
}

/**
 * A connected number with its credentials already decrypted.
 *
 * `accessToken` and `appSecret` are plaintext secrets — never log this
 * object, and never return it from an API route.
 */
export interface WhatsAppChannel {
  id: string;
  accountId: string;
  provider: WhatsAppProvider;
  /** Operator-facing name. Falls back to the number when unset. */
  label: string | null;
  /** Whapi: channel id. Meta: phone number id. */
  phoneNumberId: string;
  /** Whapi: the connected phone number. Meta: the WABA id. */
  wabaId: string | null;
  /** DECRYPTED. Whapi channel token, or Meta permanent access token. */
  accessToken: string;
  /** DECRYPTED. Meta app secret for webhook HMAC; null for Whapi. */
  appSecret: string | null;
  isPrimary: boolean;
  mirrorInboundMedia: boolean;
  status: string;
  /** Connection order; the tie-breaker between several same-provider numbers. */
  createdAt?: string | null;
  /**
   * When the number last linked; null when it never has. Loaded only by
   * `loadLinkedChannelsForHealth`, so that a brand-new OpenWA number's
   * first link is not announced as "connected again".
   */
  connectedAt?: string | null;
  /**
   * A staff member's own WhatsApp (migration 190, OpenWA only). Never
   * the primary, never a route target and never a bot sender; only an
   * admin, its owner or the owner's leader may send from it.
   */
  isPersonal: boolean;
  /** Limited by an admin (314): with nobody allocated, owners and admins only. */
  accessRestricted?: boolean;
  /** The owner's auth user id when `isPersonal`, else null. */
  personalUserId: string | null;
  /**
   * Scanned for the automatic messages to staff alone (443). `loadChannels`
   * leaves it out, so no chat, campaign, group, route or stand-in can pick
   * it; only `loadAutomationNumber` and the health monitor read it.
   */
  automationOnly?: boolean;
}

/** Thrown when no usable channel exists. Carries an HTTP status callers can map. */
export class ChannelError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ChannelError';
    this.code = code;
    this.status = status;
  }
}

/** Row shape as stored. Credentials here are still ciphertext. */
export interface ChannelRow {
  id: string;
  account_id: string;
  provider: string;
  label: string | null;
  phone_number_id: string;
  waba_id: string | null;
  access_token: string;
  app_secret: string | null;
  is_primary: boolean;
  mirror_inbound_media: boolean | null;
  status: string;
  created_at?: string | null;
  connected_at?: string | null;
  is_personal?: boolean | null;
  access_restricted?: boolean | null;
  automation_only?: boolean | null;
  user_id?: string | null;
}

/** What a channel needs, secrets apart (`withChannelSecrets` adds those). */
const CHANNEL_VISIBLE_COLUMNS =
  'id, account_id, provider, label, phone_number_id, waba_id, is_primary, mirror_inbound_media, status, created_at, is_personal, user_id, access_restricted, automation_only';

/** The whole row, for a service-role read: a session may not (285). */
export const CHANNEL_COLUMNS =
  'id, account_id, provider, label, phone_number_id, waba_id, access_token, app_secret, is_primary, mirror_inbound_media, status, created_at, is_personal, user_id, access_restricted, automation_only';

/**
 * Decrypt a row into a usable channel.
 *
 * A row whose credentials will not decrypt — written under a rotated
 * `ENCRYPTION_KEY` — is a hard failure rather than a skip. Unlike the
 * inbound webhook's secret scan (where skipping lets other tenants keep
 * working), a caller asking for *this* channel to send has no
 * alternative, and returning nothing would surface as the much more
 * confusing "WhatsApp not configured".
 */
export function toChannel(row: ChannelRow): WhatsAppChannel {
  let accessToken: string;
  try {
    accessToken = decrypt(row.access_token);
  } catch {
    throw new ChannelError(
      'channel_credentials_unreadable',
      `The stored token for the ${row.provider} channel could not be decrypted. ` +
        'This usually means ENCRYPTION_KEY changed since it was saved — reconnect the number in Settings → WhatsApp.',
      500
    );
  }

  let appSecret: string | null = null;
  if (row.app_secret) {
    // Best-effort: a Meta install can supply the app secret by
    // environment instead, so an unreadable one is not fatal here —
    // the webhook's fail-closed check is the real gate.
    try {
      appSecret = decrypt(row.app_secret);
    } catch {
      appSecret = null;
    }
  }

  return {
    id: row.id,
    accountId: row.account_id,
    provider: row.provider as WhatsAppProvider,
    label: row.label,
    phoneNumberId: row.phone_number_id,
    wabaId: row.waba_id,
    accessToken,
    appSecret,
    isPrimary: row.is_primary,
    // NULL predates migration 039's default; mirroring is opt-out.
    mirrorInboundMedia: row.mirror_inbound_media !== false,
    status: row.status,
    createdAt: row.created_at ?? null,
    isPersonal: row.is_personal === true,
    accessRestricted: row.access_restricted === true,
    personalUserId: row.is_personal === true ? (row.user_id ?? null) : null,
    automationOnly: row.automation_only === true,
  };
}

/**
 * The company numbers: every channel but a person's own (migration
 * 190). Bots, routes, the primary and automatic picks draw only from
 * these.
 */
export function companyChannels(
  channels: WhatsAppChannel[]
): WhatsAppChannel[] {
  return channels.filter((c) => !c.isPersonal);
}

/**
 * Every channel connected on this account, bar the number for automatic
 * messages (443), which is nobody's to pick. Empty when WhatsApp is
 * unconfigured.
 *
 * A row whose token will not decrypt (saved under a since-rotated
 * ENCRYPTION_KEY) is left out rather than failing the whole list: with
 * several numbers on an account, one broken number must not stop every
 * other number from sending. Only when EVERY row is unreadable does
 * this throw, so the operator still gets the actionable
 * `channel_credentials_unreadable` instead of "not configured".
 */
export async function loadChannels(
  db: SupabaseClient,
  accountId: string
): Promise<WhatsAppChannel[]> {
  const { data, error } = await db
    .from('whatsapp_config')
    .select(CHANNEL_VISIBLE_COLUMNS)
    .eq('account_id', accountId)
    .order('provider', { ascending: true });

  if (error) {
    // The database's own wording stays in the log; this message can
    // reach a browser (Settings → routing) and the public API.
    console.error('[channels] could not load WhatsApp channels:', error);
    throw new ChannelError(
      'channel_lookup_failed',
      'Could not load WhatsApp channels.',
      500
    );
  }

  let rows: ChannelRow[];
  try {
    rows = (await withChannelSecrets(
      (data ?? []) as unknown as Array<
        Omit<ChannelRow, 'access_token' | 'app_secret'>
      >,
      ['access_token', 'app_secret']
    )) as ChannelRow[];
  } catch (err) {
    console.error('[channels] could not load channel credentials:', err);
    throw new ChannelError(
      'channel_lookup_failed',
      'Could not load WhatsApp channels.',
      500
    );
  }

  const channels: WhatsAppChannel[] = [];
  let unreadable: ChannelError | null = null;
  for (const row of rows) {
    if (row.automation_only === true) continue;
    try {
      channels.push(toChannel(row));
    } catch (err) {
      if (!(err instanceof ChannelError)) throw err;
      unreadable = err;
      console.error(
        `[channels] skipping number ${row.id} (${row.provider}): its token cannot be decrypted`
      );
    }
  }
  if (channels.length === 0 && unreadable) throw unreadable;
  return oldestFirstPerProvider(channels);
}

/** The number for automatic messages (443), as its senders need it. */
export interface AutomationNumber {
  channel: WhatsAppChannel;
  /** Another company number may send while this one cannot. */
  fallback: boolean;
}

/**
 * The number that was scanned for the automatic messages to staff alone
 * (443), once a phone has linked to it; null when the workspace has none.
 * Service role only: no session can read the row.
 */
export async function loadAutomationNumber(
  admin: SupabaseClient,
  accountId: string
): Promise<AutomationNumber | null> {
  const { data, error } = await admin
    .from('whatsapp_config')
    .select(`${CHANNEL_COLUMNS}, automation_fallback`)
    .eq('account_id', accountId)
    .eq('automation_only', true)
    // A code nobody has scanned yet is no number.
    .not('connected_at', 'is', null)
    .maybeSingle();
  if (error) {
    console.error('[channels] could not load the automation number:', error);
    throw new ChannelError(
      'channel_lookup_failed',
      'Could not load WhatsApp channels.',
      500
    );
  }
  if (!data) return null;
  const row = data as unknown as ChannelRow & {
    automation_fallback: boolean | null;
  };
  return {
    channel: toChannel(row),
    fallback: row.automation_fallback === true,
  };
}

/**
 * Within a provider, oldest first, so "the first Whapi number" is a
 * stable answer across calls rather than whatever order the heap
 * returned. `sort` is stable, so the provider order of the read survives.
 */
function oldestFirstPerProvider(
  channels: WhatsAppChannel[]
): WhatsAppChannel[] {
  return channels.sort((a, b) =>
    a.provider === b.provider
      ? (a.createdAt ?? '').localeCompare(b.createdAt ?? '')
      : 0
  );
}

/**
 * Every linked-device number (Whapi and OpenWA) on the install, across
 * all accounts, for the channel health monitor — the one caller with no account to scope to.
 * Pass the service-role client; under RLS this would see one account.
 *
 * Only linked-device providers: their session can be logged out on the
 * phone while the token stays valid, which is exactly what nothing else
 * notices. Meta has no session to lose, so its row is left out. An undecryptable row is skipped, never fatal — unlike
 * `loadChannels` there is no "every row unreadable" error to surface,
 * because nobody is waiting on this list to send.
 */
export async function loadLinkedChannelsForHealth(
  admin: SupabaseClient
): Promise<WhatsAppChannel[]> {
  const { data, error } = await admin
    .from('whatsapp_config')
    .select(`${CHANNEL_COLUMNS}, connected_at`)
    .in('provider', ['whapi', 'openwa'])
    .order('created_at', { ascending: true });

  if (error) {
    console.error(
      '[channels] could not load linked channels for health:',
      error
    );
    throw new ChannelError(
      'channel_lookup_failed',
      'Could not load WhatsApp channels.',
      500
    );
  }

  const channels: WhatsAppChannel[] = [];
  for (const row of (data ?? []) as unknown as ChannelRow[]) {
    try {
      channels.push({
        ...toChannel(row),
        connectedAt: row.connected_at ?? null,
      });
    } catch (err) {
      if (!(err instanceof ChannelError)) throw err;
      console.error(
        `[channels] health check skipping number ${row.id}: its token cannot be decrypted`
      );
    }
  }
  return channels;
}

/** The account's fallback channel, or null when nothing is connected. */
export function primaryChannel(
  channels: WhatsAppChannel[]
): WhatsAppChannel | null {
  // A personal number (190) is never the account's fallback.
  channels = companyChannels(channels);
  if (channels.length === 0) return null;
  // The partial unique index guarantees at most one primary, but a row
  // set could arrive with none (an admin deleted the primary), so fall
  // back rather than returning null and reading as "WhatsApp not
  // configured". To a Whapi number first: the list is sorted by
  // provider, so a bare `channels[0]` is the Meta number, where every
  // free-form fallback send would be refused outside the 24h window.
  // Whapi before OpenWA keeps a pre-OpenWA install's fallback unchanged.
  return (
    channels.find((c) => c.isPrimary) ??
    channels.find((c) => c.provider === 'whapi') ??
    channels.find((c) => isLinkedDeviceProvider(c.provider)) ??
    channels[0]
  );
}

const NOT_CONFIGURED = new ChannelError(
  'whatsapp_not_configured',
  'WhatsApp not configured. Please set up your WhatsApp integration first.',
  400
);

/**
 * Which channel should `surface` send through?
 *
 * Resolution order:
 *   1. an explicit `whatsapp_routes` row for the surface — the admin
 *      selector in Settings → WhatsApp;
 *   2. the account's primary channel;
 *   3. failing both, a typed "not configured" error.
 *
 * Without a route of its own, and with a phone as the primary channel, the
 * phones share the work instead (spread.ts): the answer is the one whose turn
 * it is.
 *
 * While that number is disconnected, another one stands in for it
 * (stand-in.ts). Neither is for `ai_reply`: an AI answer is always part of
 * an ongoing chat. And `standIn: false` is for a caller that asks about the
 * routed number itself.
 */
export async function resolveChannelForSurface(
  db: SupabaseClient,
  accountId: string,
  surface: RoutingSurface,
  opts?: { standIn?: boolean }
): Promise<WhatsAppChannel> {
  return (await resolveSurfaceNumbers(db, accountId, surface, opts)).channel;
}

/** What a campaign goes out from. */
export interface SurfaceNumbers {
  /** The answer of `resolveChannelForSurface`. */
  channel: WhatsAppChannel;
  /**
   * The connected phones that share the work with it (`CampaignNumbers` in
   * broadcast-numbers.ts takes them in turn). Null: `channel` does it alone.
   */
  shared: { phones: WhatsAppChannel[]; loads: NumberLoads } | null;
}

/** `resolveChannelForSurface` for work of many messages. */
export async function resolveSurfaceNumbers(
  db: SupabaseClient,
  accountId: string,
  surface: RoutingSurface,
  { standIn = true }: { standIn?: boolean } = {}
): Promise<SurfaceNumbers> {
  const channels = await loadChannels(db, accountId);
  const route = await routeWithSource(db, accountId, surface, channels);
  if (surface === 'ai_reply') return { channel: route.channel, shared: null };

  const company = companyChannels(channels);
  const loads = await loadsFor(db, accountId, route);
  const start = sharedStart(route.channel, company, loads);
  const phones = loads?.has(route.channel.id)
    ? company.filter((c) => loads.has(c.id) && !isNumberDown(c))
    : [];
  return {
    channel: standIn ? connectedOr(start, channels) : start,
    shared: loads && phones.length > 1 ? { phones, loads } : null,
  };
}

/**
 * How busy the phones are, where `route` leaves the work to be shared: no
 * route of the surface's own, and a phone as the primary channel. Null: that
 * number does it.
 */
async function loadsFor(
  db: SupabaseClient,
  accountId: string,
  route: { channel: WhatsAppChannel; explicit: boolean }
): Promise<NumberLoads | null> {
  return route.explicit || !isLinkedDeviceProvider(route.channel.provider)
    ? null
    : loadNumberLoads(db, accountId);
}

/** `wanted`, or the number standing in for it while it is disconnected. */
function connectedOr(
  wanted: WhatsAppChannel,
  channels: readonly WhatsAppChannel[]
): WhatsAppChannel {
  if (!isNumberDown(wanted)) return wanted;
  // With nothing to stand in, the down number itself: its refusal names
  // what has to be fixed.
  return standInFor(wanted, channels) ?? wanted;
}

/**
 * The surface's route over an already-loaded channel list, and whether
 * it came from an explicit `whatsapp_routes` row (vs. the primary).
 */
async function routeWithSource(
  db: SupabaseClient,
  accountId: string,
  surface: RoutingSurface,
  channels: WhatsAppChannel[]
): Promise<{ channel: WhatsAppChannel; explicit: boolean }> {
  if (channels.length === 0) throw NOT_CONFIGURED;

  // One round trip, and a missing row is the common case (no explicit
  // route = use the primary), so `maybeSingle` rather than an error.
  const { data: route } = await db
    .from('whatsapp_routes')
    .select('config_id')
    .eq('account_id', accountId)
    .eq('surface', surface)
    .maybeSingle();

  if (route?.config_id) {
    // A route to a personal number (190) is ignored: the database
    // refuses one, and a bot must never speak from a person's phone.
    const routed = channels.find(
      (c) => c.id === route.config_id && !c.isPersonal
    );
    // A dangling route cannot normally survive — the FK cascades on
    // delete — but falling through to the primary is strictly better
    // than failing a customer-visible send over stale config.
    if (routed) return { channel: routed, explicit: true };
  }

  const primary = primaryChannel(channels);
  if (!primary) throw NOT_CONFIGURED;
  return { channel: primary, explicit: false };
}

/**
 * Channel ids `userId` is allocated to (migration 060). Empty when the
 * user is on no number — the common case, and the one where nothing
 * about channel choice changes.
 */
export async function loadUserChannelIds(
  db: SupabaseClient,
  accountId: string,
  userId: string
): Promise<string[]> {
  const { data } = await db
    .from('whatsapp_channel_members')
    .select('config_id')
    .eq('account_id', accountId)
    .eq('user_id', userId);
  return ((data ?? []) as Array<{ config_id: string }>).map((r) => r.config_id);
}

/**
 * The two numbers a conversation carries: the one it is on
 * (`channel_id`, migration 060) and the one a person pinned it to send
 * from (`send_channel_id`, migration 061), either possibly null.
 * Callers that already hold the conversation row pass these in instead
 * of paying for a second read.
 */
export interface ConversationNumbers {
  channelId: string | null;
  sendChannelId: string | null;
  /**
   * The owner of a personal chat (migration 191): everything to and from
   * their personal number lives in a chat of its own. Null (or absent)
   * for a company chat.
   */
  personalOwnerId?: string | null;
}

/**
 * A chat whose number could not be read is not a new chat: sent as one, it
 * could move to another number by itself.
 */
const CHAT_NUMBER_UNREAD = () =>
  new ChannelError(
    'channel_lookup_failed',
    "Could not read this chat's WhatsApp number. Try again.",
    500
  );

async function conversationNumbers(
  db: SupabaseClient,
  conversationId: string
): Promise<ConversationNumbers> {
  const { data, error } = await db
    .from('conversations')
    .select('channel_id, send_channel_id, personal_owner_id')
    .eq('id', conversationId)
    .maybeSingle();
  if (error) throw CHAT_NUMBER_UNREAD();
  return withLastSent(db, conversationId, {
    channelId: (data?.channel_id as string | null | undefined) ?? null,
    sendChannelId: (data?.send_channel_id as string | null | undefined) ?? null,
    personalOwnerId:
      (data?.personal_owner_id as string | null | undefined) ?? null,
  });
}

/**
 * A company chat without a `channel_id` is on the number its last message
 * went out from. Not every send fills that column: a bot's does not, nor
 * that of a person who may not use the number (`recordConversationNumber`).
 * Read as a new chat, it would move to another number by itself
 * (`SendTarget.ongoing`). Costs a read for such a chat only.
 */
async function withLastSent(
  db: SupabaseClient,
  conversationId: string,
  numbers: ConversationNumbers
): Promise<ConversationNumbers> {
  if (numbers.channelId || numbers.personalOwnerId) return numbers;
  const { data, error } = await db
    .from('messages')
    .select('channel_id')
    .eq('conversation_id', conversationId)
    .neq('sender_type', 'customer')
    // It never left, so the customer knows no number from it.
    .neq('status', 'failed')
    .not('channel_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw CHAT_NUMBER_UNREAD();
  return {
    ...numbers,
    channelId: (data?.channel_id as string | null | undefined) ?? null,
  };
}

/**
 * A personal chat (migration 191) goes out only on its owner's own
 * number: never a company number, and never anyone else's.
 */
function personalChannelFor(
  channels: WhatsAppChannel[],
  ownerId: string
): WhatsAppChannel {
  const own = channels.find(
    (c) => c.isPersonal && c.personalUserId === ownerId
  );
  if (own) return own;
  throw new ChannelError(
    'personal_number_disconnected',
    'This chat belongs to a personal WhatsApp number that is not connected.',
    409
  );
}

/** A bot never speaks in a personal chat (migration 191). */
const PERSONAL_CHAT = () =>
  new ChannelError(
    'personal_chat',
    'This chat is on a personal WhatsApp number; bots do not send in it.',
    409
  );

/**
 * The number a person pinned this chat to (migration 061), if it is
 * still connected. A pin to a since-disconnected number is cleared by
 * the FK, but a stale read is harmless: it simply is not found here.
 */
function pinnedChannel(
  channels: WhatsAppChannel[],
  sendChannelId: string | null
): WhatsAppChannel | null {
  return sendChannelId
    ? (channels.find((c) => c.id === sendChannelId) ?? null)
    : null;
}

/**
 * Which number does a member's NEW chat start from?
 *
 * Pure, so the rule is testable without a database. A member allocated
 * to one or more numbers starts from one of them — the routed number if
 * it is theirs, else their primary, else the oldest. A member on no
 * number gets the route, exactly as before migration 060 — unless
 * `sharedIds` says the routed number belongs to other people, in which
 * case a shared number (nobody allocated) is used instead, preferring
 * the routed number's provider, then its kind: for a phone another phone,
 * since the Cloud API refuses a new chat's plain text. Starting a chat
 * from someone else's number would hand it to their team and is refused
 * by the database (`conversations_channel_guard`, 062) anyway.
 *
 * Admins may use every number; callers pass no `sharedIds` for them.
 */
export function pickChannelForUser(
  channels: WhatsAppChannel[],
  allocatedIds: readonly string[],
  routed: WhatsAppChannel,
  sharedIds?: ReadonlySet<string>
): WhatsAppChannel {
  const mine = channels.filter((c) => allocatedIds.includes(c.id));
  if (mine.length > 0) {
    if (mine.some((c) => c.id === routed.id)) return routed;
    return mine.find((c) => c.isPrimary) ?? mine[0];
  }
  if (!sharedIds || sharedIds.has(routed.id)) return routed;
  const shared = channels.filter((c) => sharedIds.has(c.id));
  return (
    shared.find((c) => c.provider === routed.provider && c.isPrimary) ??
    shared.find((c) => c.provider === routed.provider) ??
    shared.find((c) => isSameKindOfNumber(c.provider, routed.provider)) ??
    shared[0] ??
    // Nothing this member may use: fall back to the route rather than
    // failing the send; the database decides whether it may be stamped.
    routed
  );
}

/**
 * The channel on `provider` to use, now that a provider can have more
 * than one number (migration 060). Tries `preferIds` in order — the
 * caller's best guesses, e.g. the thread's own number, then the
 * sender's allocations — then the primary, then the oldest. Null when
 * that provider is not connected at all.
 */
export function pickByProvider(
  channels: WhatsAppChannel[],
  provider: WhatsAppProvider,
  preferIds: ReadonlyArray<string | null | undefined> = []
): WhatsAppChannel | null {
  const candidates = channels.filter((c) => c.provider === provider);
  if (candidates.length === 0) return null;
  for (const id of preferIds) {
    const hit = id ? candidates.find((c) => c.id === id) : undefined;
    if (hit) return hit;
  }
  // An explicit hit above may be a personal number (a person replying
  // in their own thread); a fallback never is (190).
  const company = companyChannels(candidates);
  if (company.length === 0) return null;
  return company.find((c) => c.isPrimary) ?? company[0];
}

/**
 * Who may start a chat from which number (migrations 060 and 314):
 * `mine`, the numbers `userId` is allocated to; `shared`, those nobody
 * is allocated to and no admin limited. One read answers both.
 */
async function numbersOf(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  channels: readonly WhatsAppChannel[]
): Promise<{ mine: string[]; shared: Set<string> }> {
  const { data } = await db
    .from('whatsapp_channel_members')
    .select('config_id, user_id')
    .eq('account_id', accountId);
  const rows = (data ?? []) as Array<{ config_id: string; user_id: string }>;
  // 314: a limited number nobody is left on is not shared.
  const restricted = new Set(rows.map((r) => r.config_id));
  return {
    mine: rows.filter((r) => r.user_id === userId).map((r) => r.config_id),
    shared: new Set(
      channels
        .filter((c) => !restricted.has(c.id) && !c.accessRestricted)
        .map((c) => c.id)
    ),
  };
}

/** Owners and admins may use every number. */
async function mayUseEveryNumber(
  db: SupabaseClient,
  accountId: string,
  userId: string
): Promise<boolean> {
  const { data } = await db
    .from('profiles')
    .select('account_role')
    .eq('user_id', userId)
    .eq('account_id', accountId)
    .maybeSingle();
  const role = data?.account_role as string | undefined;
  return role === 'admin' || role === 'owner';
}

/** How a new chat may start. */
interface NewChat {
  /**
   * The phones share new chats (spread.ts). False where only the kind of
   * number matters, and for a chat that already has a number.
   */
  share: boolean;
  /** The number the sender's screen named (`sharedStart`). */
  shownId?: string | null;
}

/**
 * The number a person's NEW chat starts from, over loaded channels:
 * the surface route, adjusted for who is sending (`pickChannelForUser`).
 * While the phones share new chats, the one whose turn it is of those this
 * person may use: their own and the shared ones alike, or somebody who was
 * given the default number would start every chat from it. While that number is
 * disconnected, a connected one this person may use stands in for it. The
 * profile is read only when it matters whether the sender is an admin (who may
 * use any number).
 */
async function startFor(
  db: SupabaseClient,
  accountId: string,
  surface: RoutingSurface,
  senderUserId: string | null | undefined,
  allChannels: WhatsAppChannel[],
  { share, shownId }: NewChat
): Promise<WhatsAppChannel> {
  // A company chat never starts on a personal number (191).
  const channels = companyChannels(allChannels);
  const route = await routeWithSource(db, accountId, surface, channels);
  const { channel: routed } = route;
  const loads = share ? await loadsFor(db, accountId, route) : null;
  if (!senderUserId) {
    return connectedOr(sharedStart(routed, channels, loads, shownId), channels);
  }

  const { mine, shared } = await numbersOf(
    db,
    accountId,
    senderUserId,
    channels
  );
  let everyNumber: boolean | null = null;
  let wanted = routed;
  if (mine.length > 0) {
    wanted = pickChannelForUser(channels, mine, routed);
  } else if (!shared.has(routed.id)) {
    everyNumber = await mayUseEveryNumber(db, accountId, senderUserId);
    if (!everyNumber) wanted = pickChannelForUser(channels, [], routed, shared);
  }
  if (!loads && !isNumberDown(wanted)) return wanted;

  everyNumber ??= await mayUseEveryNumber(db, accountId, senderUserId);
  const usableIds = everyNumber ? null : new Set([...mine, ...shared]);
  wanted = sharedStart(
    wanted,
    channels.filter((c) => !usableIds || usableIds.has(c.id)),
    loads,
    shownId
  );
  if (!isNumberDown(wanted)) return wanted;
  return (
    standInFor(wanted, channels, { allowedIds: usableIds, preferIds: mine }) ??
    wanted
  );
}

/**
 * `phoneToStartFrom` for a person, who may use their own numbers and the
 * shared ones, and an admin every number. The profile is read only when
 * the answer depends on it. Asking for a Whapi number alone, as this did,
 * skipped a person's OpenWA one and started their chats from the default:
 * 338 of them in the 30 days before 2026-12-16.
 *
 * While the phones share new chats, the one whose turn it is, as in
 * `startFor`. `officialChatId`: a chat that is on the official number. It
 * stays on the phone it went over before.
 */
async function startOnPhone(
  db: SupabaseClient,
  accountId: string,
  kind: WhatsAppProvider,
  senderUserId: string | null | undefined,
  channels: WhatsAppChannel[],
  {
    officialChatId,
    shownId,
  }: { officialChatId: string | null; shownId?: string | null }
): Promise<WhatsAppChannel | null> {
  const { mine, shared } = senderUserId
    ? await numbersOf(db, accountId, senderUserId, channels)
    : { mine: [], shared: new Set<string>() };
  let usableIds: ReadonlySet<string> | null = senderUserId
    ? new Set([...mine, ...shared])
    : null;
  let best = phoneToStartFrom(channels, kind, mine, usableIds);
  if (!best) return null;
  const loads = await loadNumberLoads(db, accountId);
  if (
    senderUserId &&
    (loads || !mine.includes(best.id) || isNumberDown(best)) &&
    (await mayUseEveryNumber(db, accountId, senderUserId))
  ) {
    usableIds = null;
    best = phoneToStartFrom(channels, kind, mine, null) ?? best;
  }
  if (!loads) return best;

  const usable = channels.filter((c) => !usableIds || usableIds.has(c.id));
  const last = officialChatId
    ? await lastPhoneOf(db, officialChatId, usable)
    : null;
  return last ?? sharedStart(best, usable, loads, shownId);
}

/**
 * The connected phone of `channels` a chat last went over, for a chat on the
 * official number whose next message belongs on a phone. Shared anew for each
 * message, a flow's questions would come from one number after the other.
 */
async function lastPhoneOf(
  db: SupabaseClient,
  conversationId: string,
  channels: readonly WhatsAppChannel[]
): Promise<WhatsAppChannel | null> {
  const phones = channels.filter((c) => isLinkedDeviceProvider(c.provider));
  const { data, error } = await db
    .from('messages')
    .select('channel_id')
    .eq('conversation_id', conversationId)
    .neq('status', 'failed')
    .in(
      'channel_id',
      phones.map((c) => c.id)
    )
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw CHAT_NUMBER_UNREAD();
  const last = phones.find((c) => c.id === data?.channel_id);
  return last && !isNumberDown(last) ? last : null;
}

/**
 * The provider the first send of a chat with no number would use, read
 * without decrypting any token: for a caller that only needs the kind
 * of number, such as the message check's "starts a chat" (a chat opened
 * from Contacts has no `channel_id` until its first send stamps one).
 * With `conversationId`, a chat the customer has written in follows
 * their last inbound message, as the real send does (`replyFrom`);
 * otherwise, or with no such message, the person's NEW chat number
 * (`startFor`). Null when nothing is connected or a read fails. Unlike
 * `loadChannels` it cannot skip an undecryptable row, since it decrypts
 * nothing.
 */
export async function newChatProvider(
  db: SupabaseClient,
  accountId: string,
  surface: RoutingSurface,
  senderUserId: string,
  conversationId?: string
): Promise<WhatsAppProvider | null> {
  try {
    const { data, error } = await db
      .from('whatsapp_config')
      .select(
        'id, provider, is_primary, status, created_at, is_personal, user_id, access_restricted'
      )
      .eq('account_id', accountId)
      // The number for automatic messages (443) starts no chat.
      .eq('automation_only', false)
      .order('provider', { ascending: true });
    if (error || !data?.length) return null;
    const rows = data as Array<{
      id: string;
      provider: string;
      is_primary: boolean | null;
      status: string | null;
      created_at: string | null;
      is_personal: boolean | null;
      access_restricted: boolean | null;
      user_id: string | null;
    }>;
    // Only id, provider, isPrimary, status and createdAt steer the choice;
    // the credential fields stay empty.
    // A personal number (191) only ever carries its own personal chats.
    const channels = oldestFirstPerProvider(
      rows
        .filter((r) => isWhatsAppProvider(r.provider) && r.is_personal !== true)
        .map((r) => ({
          id: r.id,
          accountId,
          provider: r.provider as WhatsAppProvider,
          label: null,
          phoneNumberId: '',
          wabaId: null,
          accessToken: '',
          appSecret: null,
          isPrimary: r.is_primary === true,
          mirrorInboundMedia: false,
          status: r.status ?? '',
          createdAt: r.created_at ?? null,
          isPersonal: r.is_personal === true,
          accessRestricted: r.access_restricted === true,
          personalUserId: r.is_personal === true ? (r.user_id ?? null) : null,
        }))
    );
    if (channels.length === 0) return null;
    const start = conversationId
      ? (
          await replyFrom(
            db,
            accountId,
            conversationId,
            surface,
            senderUserId,
            channels,
            await withLastSent(db, conversationId, {
              channelId: null,
              sendChannelId: null,
            }),
            { share: false }
          )
        ).channel
      : await startFor(db, accountId, surface, senderUserId, channels, {
          share: false,
        });
    return start.provider;
  } catch {
    return null;
  }
}

/** The number a send goes out on, and whose choice it was. */
export interface SendTarget {
  channel: WhatsAppChannel;
  /**
   * True: the number this conversation is on (a person's pin, the number
   * the customer wrote to, the one it was started from). It is returned
   * even while it is disconnected: the CRM never moves an ongoing chat by
   * itself, the person is asked. False: picked for a new chat, where a
   * connected number may stand in.
   */
  ongoing: boolean;
}

/**
 * Reply-to-the-customer resolution over loaded channels and the
 * conversation's numbers. See `resolveReplyChannel`.
 */
async function replyFrom(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  fallbackSurface: RoutingSurface,
  senderUserId: string | null | undefined,
  channels: WhatsAppChannel[],
  numbers: ConversationNumbers,
  newChat: NewChat
): Promise<SendTarget> {
  const { data: lastInbound, error } = await db
    .from('messages')
    .select('provider, channel_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw CHAT_NUMBER_UNREAD();

  // A company chat never answers from a personal number (191): what a
  // customer writes to one lands in that person's own chat instead.
  const usable = companyChannels(channels);

  const exactId =
    (lastInbound?.channel_id as string | null | undefined) ?? null;
  const exact = exactId ? usable.find((c) => c.id === exactId) : undefined;
  if (exact) return { channel: exact, ongoing: true };

  const provider = lastInbound?.provider as WhatsAppProvider | undefined;
  if (provider) {
    const match = pickByProvider(usable, provider, [numbers.channelId]);
    if (match) return { channel: match, ongoing: true };
    // The channel that carried the conversation has since been
    // disconnected. Fall through rather than fail: the customer still
    // deserves a reply, even from the other number.
  } else if (numbers.channelId) {
    const started = usable.find((c) => c.id === numbers.channelId);
    if (started) return { channel: started, ongoing: true };
  }

  return {
    channel: await startFor(
      db,
      accountId,
      fallbackSurface,
      senderUserId,
      channels,
      newChat
    ),
    ongoing: false,
  };
}

/**
 * Which channel should a reply to `conversationId` go out on?
 *
 * Conversations are one-per-contact and channel-agnostic (migration
 * 046 deliberately did not split them), so the thread itself cannot
 * answer this. The customer's own last inbound message can: replying on
 * the number they wrote to is the only behaviour that isn't surprising,
 * and on Meta it is also the only one that stays inside the 24-hour
 * service window they opened.
 *
 * That message names its exact number (`channel_id`, migration 060).
 * Older rows carry only a `provider`, which stopped being unique once
 * an account could hold two Whapi numbers — for those, the thread's
 * own number breaks the tie.
 *
 * With no inbound history — an agent-initiated thread — the thread
 * keeps the number it was started from, and failing that it starts
 * from the sender's allocated number or the `inbox` route.
 *
 * This ignores a person's pin (061) on purpose — it answers "where is
 * the customer", which `resolveSendChannel` then weighs against the pin.
 */
export async function resolveReplyChannel(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  fallbackSurface: RoutingSurface = 'inbox',
  senderUserId?: string | null
): Promise<WhatsAppChannel> {
  const channels = await loadChannels(db, accountId);
  if (channels.length === 0) throw NOT_CONFIGURED;
  const { channel } = await replyFrom(
    db,
    accountId,
    conversationId,
    fallbackSurface,
    senderUserId,
    channels,
    await conversationNumbers(db, conversationId),
    // Asked about a chat there is, for a reaction in it.
    { share: false }
  );
  return channel;
}

/**
 * The single entry point every send site uses.
 *
 * Two rules, and which applies depends on who is talking:
 *
 *   * A HUMAN replying in a thread (`inbox`, and the public API's
 *     equivalent) follows the customer: the reply goes out on the
 *     number they last wrote to. Anything else is surprising — the
 *     customer sees an answer arrive from a number they never
 *     contacted — and on Meta it also lands outside the 24-hour window
 *     they just opened, where a free-form reply is refused outright.
 *
 *   * A BOT or campaign (`broadcast`, `automation`, `flow`, `ai_reply`)
 *     obeys the admin's route instead. This is the whole point of the
 *     selector: routing automations to the marketing number has to hold
 *     even when the trigger was an inbound message on the other one.
 *     (Within a provider, see `resolveBotChannel`.)
 *
 * A person's pin on the chat (migration 061) sits above both.
 *
 * `preferredProvider` sits above the two rules too (but below the pin):
 * the caller has already decided which *kind* of number this send
 * belongs on. The Contact detail view is the one place that needs it —
 * it initiates rather than replies, so there is no customer to follow,
 * and the two actions it offers map onto the two kinds by nature. A
 * free-form "Send message" belongs on a phone number (Whapi or OpenWA: no
 * service window, no template registry), and "Send template" belongs on
 * the Meta number (approved templates are exactly what opens a
 * business-initiated conversation there). A pin of the other kind
 * yields to it — unless that kind is not connected at all, when the
 * pin is the best answer there is. The thread's own number of that kind
 * wins, then one the sender is allocated to.
 *
 * A NEW chat starts from the phone whose turn it is (spread.ts), and one
 * that is disconnected is never asked (stand-in.ts); an ongoing chat keeps
 * its own (`SendTarget.ongoing`), and the person is asked whether to switch.
 *
 * `senderUserId` is the signed-in human, when there is one. It only
 * matters for a chat with no number yet, which starts from one they may
 * use (migration 060/062).
 *
 * `preloaded` lets a caller that already read the conversation row (the
 * send core does) skip reading it again on this hot path.
 */
export async function resolveSendChannel(
  db: SupabaseClient,
  accountId: string,
  surface: RoutingSurface,
  conversationId?: string | null,
  preferredProvider?: WhatsAppProvider | null,
  senderUserId?: string | null,
  preloaded?: ConversationNumbers
): Promise<WhatsAppChannel> {
  const target = await resolveSendTarget(db, accountId, surface, {
    conversationId,
    preferredProvider,
    senderUserId,
    preloaded,
  });
  return target.channel;
}

/** `resolveSendChannel`, and whether the number is the chat's own. */
export async function resolveSendTarget(
  db: SupabaseClient,
  accountId: string,
  surface: RoutingSurface,
  opts: {
    conversationId?: string | null;
    preferredProvider?: WhatsAppProvider | null;
    senderUserId?: string | null;
    preloaded?: ConversationNumbers;
    /**
     * Numbers whose gateway has just refused this very send as logged
     * out: down from here on, whatever their stored status still says.
     */
    downIds?: readonly string[];
    /** The number the sender's screen named for a new chat (`sharedStart`). */
    shownId?: string | null;
  }
): Promise<SendTarget> {
  const { conversationId, preferredProvider, senderUserId, downIds, shownId } =
    opts;
  let channels = await loadChannels(db, accountId);
  if (channels.length === 0) throw NOT_CONFIGURED;
  if (downIds?.length) {
    channels = channels.map((c) =>
      downIds.includes(c.id) ? { ...c, status: 'disconnected' } : c
    );
  }

  let numbers: ConversationNumbers | null = null;
  if (conversationId) {
    numbers = opts.preloaded
      ? await withLastSent(db, conversationId, opts.preloaded)
      : await conversationNumbers(db, conversationId);
  }

  // A personal chat (191) goes out on its owner's number or not at all,
  // whatever the surface or the caller's preferred provider.
  if (numbers?.personalOwnerId) {
    return {
      channel: personalChannelFor(channels, numbers.personalOwnerId),
      ongoing: true,
    };
  }
  channels = companyChannels(channels);
  if (channels.length === 0) throw NOT_CONFIGURED;

  // A person pinned this chat to a number (migration 061): everything
  // in it goes out there until someone changes it back.
  const pinned = pinnedChannel(channels, numbers?.sendChannelId ?? null);
  if (
    pinned &&
    (!preferredProvider ||
      isSameKindOfNumber(pinned.provider, preferredProvider) ||
      !channels.some((c) => isSameKindOfNumber(c.provider, preferredProvider)))
  ) {
    return { channel: pinned, ongoing: true };
  }

  if (preferredProvider && isLinkedDeviceProvider(preferredProvider)) {
    const own = channels.find(
      (c) => c.id === numbers?.channelId && isLinkedDeviceProvider(c.provider)
    );
    if (own) return { channel: own, ongoing: true };
    const phone = await startOnPhone(
      db,
      accountId,
      preferredProvider,
      senderUserId,
      channels,
      {
        officialChatId: numbers?.channelId ? (conversationId ?? null) : null,
        shownId,
      }
    );
    if (phone) return { channel: phone, ongoing: false };
  } else if (preferredProvider) {
    const allocated = senderUserId
      ? await loadUserChannelIds(db, accountId, senderUserId)
      : [];
    const byProvider = pickByProvider(channels, preferredProvider, [
      numbers?.channelId,
      ...allocated,
    ]);
    if (byProvider) {
      return {
        channel: byProvider,
        ongoing: byProvider.id === numbers?.channelId,
      };
    }
  }

  const followsTheCustomer = surface === 'inbox' || surface === 'api';
  if (followsTheCustomer && conversationId && numbers) {
    return replyFrom(
      db,
      accountId,
      conversationId,
      surface,
      senderUserId,
      channels,
      numbers,
      { share: true, shownId }
    );
  }

  return {
    channel: await startFor(db, accountId, surface, senderUserId, channels, {
      share: !numbers?.channelId,
      shownId,
    }),
    ongoing: false,
  };
}

/**
 * Which number a BOT answer in an existing thread goes out on.
 *
 * The admin's route picks the *kind* of number: the Cloud API, or a phone
 * (Whapi, OpenWA). Routing automations to Meta relies on that, and it
 * still wins across kinds. But two phones are interchangeable in
 * capability and not in who the customer thinks they are talking to: a
 * customer who wrote to Support must not get the flow's next question
 * from Sales. So a thread that is on a phone stays on it when the route
 * is a phone, disconnected or not: an ongoing chat is never moved without
 * asking. A person's pin (061) wins over both.
 *
 * A chat with no number yet goes out on the phone whose turn it is, or with
 * a route of the surface's own on that one, or while it is disconnected on
 * another (`resolveChannelForSurface`, which this is without a conversation).
 * So does a chat on the Cloud API when the route is a phone, but only once:
 * after that it stays on that phone (`lastPhoneOf`).
 */
export async function resolveBotChannel(
  db: SupabaseClient,
  accountId: string,
  surface: RoutingSurface,
  conversationId?: string | null
): Promise<WhatsAppChannel> {
  const channels = await loadChannels(db, accountId);
  const route = await routeWithSource(db, accountId, surface, channels);
  const { channel: routed } = route;
  if (!conversationId) {
    const loads = await loadsFor(db, accountId, route);
    return connectedOr(
      sharedStart(routed, companyChannels(channels), loads),
      channels
    );
  }

  const {
    channelId: threadChannelId,
    sendChannelId,
    personalOwnerId,
  } = await conversationNumbers(db, conversationId);
  if (personalOwnerId) throw PERSONAL_CHAT();

  // The bot answering in a pinned chat follows the pin too — the
  // customer is now talking to that number, and a flow's next question
  // arriving from the old one would undo the agent's switch.
  // A personal number (190) never carries a bot.
  const company = companyChannels(channels);
  const pinned = pinnedChannel(company, sendChannelId);
  if (pinned) return pinned;

  const onThread = threadChannelId
    ? company.find((c) => c.id === threadChannelId)
    : undefined;
  if (onThread && isSameKindOfNumber(onThread.provider, routed.provider))
    return onThread;
  const loads = await loadsFor(db, accountId, route);
  const last =
    loads && threadChannelId
      ? await lastPhoneOf(db, conversationId, company)
      : null;
  return last ?? connectedOr(sharedStart(routed, company, loads), company);
}

/**
 * The number the AI agent would answer this chat from — the question
 * its gate asks before spending a token.
 *
 * Same as `resolveBotChannel` (which is what the reply is then sent
 * with), except that an EXPLICIT `ai_reply` route is taken literally:
 * routing the bot to "Sales" means it answers on Sales only, and a
 * "Support" number of the same provider stays human. Without that, the
 * same-provider rule would put the bot on every Whapi number.
 */
export async function resolveAiReplyChannel(
  db: SupabaseClient,
  accountId: string,
  conversationId: string
): Promise<WhatsAppChannel> {
  const channels = await loadChannels(db, accountId);
  const { channel: routed, explicit } = await routeWithSource(
    db,
    accountId,
    'ai_reply',
    channels
  );
  const {
    channelId: threadChannelId,
    sendChannelId,
    personalOwnerId,
  } = await conversationNumbers(db, conversationId);
  if (personalOwnerId) throw PERSONAL_CHAT();

  // As in resolveBotChannel: never a personal number (190).
  const company = companyChannels(channels);
  const pinned = pinnedChannel(company, sendChannelId);
  if (pinned) return pinned;
  if (explicit) return routed;

  const onThread = threadChannelId
    ? company.find((c) => c.id === threadChannelId)
    : undefined;
  return onThread && onThread.provider === routed.provider ? onThread : routed;
}

/**
 * The account's channel on `provider`, or null when that provider is
 * not connected. Never throws for "not connected" — callers use the
 * null to fall back, and the typed "not configured" error belongs to
 * the surface resolvers, which know whether *anything* is connected.
 * With several numbers on that provider, the primary, then the oldest.
 */
export async function resolveChannelByProvider(
  db: SupabaseClient,
  accountId: string,
  provider: WhatsAppProvider
): Promise<WhatsAppChannel | null> {
  const channels = await loadChannels(db, accountId);
  return pickByProvider(channels, provider);
}

export function isWhatsAppProvider(value: unknown): value is WhatsAppProvider {
  return value === 'whapi' || value === 'meta' || value === 'openwa';
}

/** Human-readable name for logs, errors, and the routing selector. */
export function describeChannel(channel: WhatsAppChannel): string {
  const name = channel.label || channel.wabaId || channel.phoneNumberId;
  return `${name} (${PROVIDER_LABELS[channel.provider]})`;
}
