// ============================================================
// WhatsApp groups — server-side helpers shared by the route handlers
// (migration 114). The meetings pattern: access is judged through the
// caller's RLS client (`whatsapp_groups` SELECT is
// `whatsapp_group_can_view`, managing is the `whatsapp_group_can_manage`
// RPC); the service role writes, and only after that check and after
// the Whapi call succeeded. Tokens come from `channels.ts` only.
// ============================================================

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { serverSupabaseUrl } from '@/lib/supabase/urls';
import {
  ChannelError,
  loadChannels,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import {
  describeGroupFailure,
  gatewayFor,
  GroupCreateUnsupportedError,
  GroupsUnsupportedError,
  isGroupId,
  ourRoleIn,
  type Group,
  type GroupFailureKey,
} from '@/lib/whatsapp/groups';
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';
import { probeChannel } from '@/lib/whatsapp/provider';
import { WhapiError } from '@/lib/whatsapp/whapi-api';
import { OpenWAError } from '@/lib/whatsapp/openwa-api';
import { OpenWAGroupUnsupportedError } from '@/lib/whatsapp/openwa-groups';

import { submissionGroupIds } from './submission-ids';
import { parseGroupSettings, type WhatsappGroupRow } from './types';

export { submissionGroupIds };

export const GROUP_COLUMNS =
  'id, account_id, channel_id, wa_group_id, name, description, icon_url, participants_count, settings, our_role, created_by, personal_owner_id, created_at, synced_at, last_message_at, left_at';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && UUID_RE.test(v);

let _admin: SupabaseClient | null = null;
/** Lazy service-role client (same shape as lib/meetings/server.ts). */
export function supabaseAdmin(): SupabaseClient {
  if (!_admin) {
    _admin = createClient(
      serverSupabaseUrl(),
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _admin;
}

/** A refusal a route answers as `{ error, code }` with `status`. */
export class GroupHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'GroupHttpError';
  }
}

const FAILURES: Record<GroupFailureKey, [number, string]> = {
  not_whapi: [400, 'WhatsApp groups need a Whapi or company OpenWA number'],
  not_admin: [403, "Your number isn't an admin of this group"],
  group_not_found: [404, "This group isn't on the number any more"],
  already_member: [409, 'That person is already in the group'],
  rate_limited: [429, 'WhatsApp is rate limiting this number; try later'],
  channel_disconnected: [503, "The group's number is disconnected"],
  billing: [402, "The number's Whapi plan has run out"],
  invalid_request: [400, 'WhatsApp refused the request as invalid'],
  gateway_unavailable: [502, 'WhatsApp did not respond; try again'],
  // Never thrown by a call; listed so the map stays total.
  time_budget: [503, 'Stopped before the time limit; try again'],
  create_unsupported: [
    422,
    "This number's WhatsApp gateway can't create groups. Create the group on a Whapi number; this number can still join, chat in and manage groups.",
  ],
  unsupported: [
    422,
    "This number's WhatsApp gateway doesn't support that action.",
  ],
  unknown: [502, 'WhatsApp refused the request'],
};

/** The status and wording for a failed group call, by its stable key. */
export function groupFailure(key: GroupFailureKey): {
  status: number;
  error: string;
} {
  const [status, error] = FAILURES[key];
  return { status, error };
}

/**
 * The one catch of every group route: our own refusals, a Whapi or
 * channel failure as `{ error, code }`, anything else through
 * `toErrorResponse` (auth errors keep their status; the rest is 500).
 */
export function groupErrorResponse(err: unknown): NextResponse {
  if (err instanceof GroupHttpError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.status }
    );
  }
  if (
    err instanceof WhapiError ||
    err instanceof OpenWAError ||
    err instanceof GroupsUnsupportedError ||
    err instanceof GroupCreateUnsupportedError ||
    err instanceof OpenWAGroupUnsupportedError
  ) {
    const code = describeGroupFailure(err);
    const { status, error } = groupFailure(code);
    if (code === 'unknown' || code === 'gateway_unavailable') {
      console.error('[groups] gateway call failed', err);
    }
    return NextResponse.json({ error, code }, { status });
  }
  if (err instanceof ChannelError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.status }
    );
  }
  return toErrorResponse(err);
}

type Caller = { supabase: SupabaseClient; accountId: string };

/**
 * The group, read through the caller's RLS (invisible → 404); with
 * `manage`, also `whatsapp_group_can_manage` (→ 403). The mirror of a
 * submission group is 404 for everyone, admins too: its screens and its
 * rules are the submission module's (299 hides it in SQL as well). A
 * failed read is 503, never a 404/403 on a blip.
 */
export async function loadGroupForCaller(
  ctx: Caller,
  id: string,
  opts: { manage?: boolean } = {}
): Promise<WhatsappGroupRow> {
  if (!isUuid(id))
    throw new GroupHttpError(404, 'not_found', 'Group not found');
  const { data, error } = await ctx.supabase
    .from('whatsapp_groups')
    .select(GROUP_COLUMNS)
    .eq('account_id', ctx.accountId)
    .eq('id', id)
    .maybeSingle();
  if (error) {
    console.error('[groups] group read failed', error);
    throw new GroupHttpError(503, 'unavailable', 'Could not load the group');
  }
  if (!data) throw new GroupHttpError(404, 'not_found', 'Group not found');
  const group = data as WhatsappGroupRow;
  const submission = await submissionGroupIds(supabaseAdmin(), ctx.accountId, [
    group.wa_group_id,
  ]).catch((err) => {
    console.error('[groups] submission check failed', err);
    throw new GroupHttpError(503, 'unavailable', 'Could not load the group');
  });
  if (submission.has(group.wa_group_id)) {
    throw new GroupHttpError(404, 'not_found', 'Group not found');
  }
  if (opts.manage && !(await callerCanManage(ctx.supabase, id))) {
    throw new GroupHttpError(403, 'not_allowed', "You can't manage this group");
  }
  return group;
}

/** `whatsapp_group_can_manage` for the caller; a failed call is 503. */
export async function callerCanManage(
  supabase: SupabaseClient,
  groupId: string
): Promise<boolean> {
  const { data, error } = await supabase.rpc('whatsapp_group_can_manage', {
    p_group: groupId,
  });
  if (error) {
    console.error('[groups] can_manage failed', error);
    throw new GroupHttpError(503, 'unavailable', 'Could not check access');
  }
  return data === true;
}

/**
 * The account's group-hosting number (Whapi or OpenWA, company or
 * personal since 388) by id. Creating on a personal number is refused by
 * createGroup, not here.
 */
export async function loadGroupChannel(
  accountId: string,
  channelId: string | null
): Promise<WhatsAppChannel> {
  const channels = channelId
    ? await loadChannels(supabaseAdmin(), accountId)
    : [];
  const channel = channels.find((c) => c.id === channelId);
  if (!channel) {
    throw new GroupHttpError(
      409,
      'number_removed',
      "The group's number is no longer connected"
    );
  }
  gatewayFor(channel); // throws GroupsUnsupportedError for Meta
  return channel;
}

/** The number a group lives on, ready to call its gateway with. */
export function channelForGroup(
  group: Pick<WhatsappGroupRow, 'account_id' | 'channel_id'>
): Promise<WhatsAppChannel> {
  return loadGroupChannel(group.account_id, group.channel_id);
}

/**
 * Did a failed leave find us already out? Only a 404 says so, and a
 * wrong or revoked token is a 404 too, often with no wording to tell
 * them apart. Deleting after that would keep our number in the group
 * with no way back, so a 404 naming the token never counts, and any
 * other counts only once the number itself answers a probe as
 * authorized. A probe that throws, says unauthorized or has nothing to
 * say means the leave failed.
 */
export async function isAlreadyOutOfGroup(
  err: unknown,
  channel: WhatsAppChannel
): Promise<boolean> {
  if (err instanceof OpenWAError) {
    // OpenWA: a 404 on the group path is the group; on the session path
    // it is the session, which never counts.
    if (err.status !== 404 || err.route !== 'message') return false;
  } else {
    if (!(err instanceof WhapiError) || !err.isGroupNotFound) return false;
    if (/service not found/i.test(err.message)) return false;
  }
  try {
    return (await probeChannel(channel))?.authorized === true;
  } catch (probeErr) {
    console.error('[groups] probe after a leave 404 failed', probeErr);
    return false;
  }
}

/** A failed leave in plain words, for the delete route's `failed` list. */
export function leaveFailureReason(err: unknown): string {
  if (err instanceof GroupHttpError || err instanceof ChannelError) {
    return err.message;
  }
  // Leaving needs no admin rights, so a 401/403 here is the number. So
  // is a 404: it only gets here when `isAlreadyOutOfGroup` said no.
  if (err instanceof WhapiError && (err.isAuthError || err.isGroupNotFound)) {
    return groupFailure('channel_disconnected').error;
  }
  if (
    err instanceof OpenWAError &&
    (err.status === 401 || err.status === 403 || err.status === 404)
  ) {
    return groupFailure('channel_disconnected').error;
  }
  return groupFailure(describeGroupFailure(err)).error;
}

const PAGE = 1000;

/**
 * Every submission group's WhatsApp id in the account, ACTIVE or ENDED:
 * the Groups list drops `whatsapp_groups` rows that mirror one. Paged
 * like `groupIdsOnChannel`: a cut list would let a mirror back in. The
 * ids are compared on the server and never reach the client.
 */
export async function accountSubmissionWaIds(
  admin: SupabaseClient,
  accountId: string
): Promise<Set<string>> {
  const out = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin
      .from('submission_groups')
      .select('wa_group_id')
      .eq('account_id', accountId)
      .not('wa_group_id', 'is', null)
      .order('wa_group_id')
      .range(from, from + PAGE - 1);
    if (error) throw error;
    const rows = (data ?? []) as Array<{ wa_group_id: string | null }>;
    for (const r of rows) if (r.wa_group_id) out.add(r.wa_group_id);
    if (rows.length < PAGE) return out;
  }
}

/**
 * Every `wa_group_id` a table holds for one number, paged because
 * PostgREST caps a read: a cut list would let Sync bring a group back.
 */
export async function groupIdsOnChannel(
  admin: SupabaseClient,
  table: 'submission_groups' | 'whatsapp_group_tombstones',
  accountId: string,
  channelId: string
): Promise<Set<string>> {
  const out = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin
      .from(table)
      .select('wa_group_id')
      .eq('account_id', accountId)
      .eq('channel_id', channelId)
      .order('wa_group_id')
      .range(from, from + PAGE - 1);
    if (error) throw error;
    const rows = (data ?? []) as Array<{ wa_group_id: string | null }>;
    for (const r of rows) if (r.wa_group_id) out.add(r.wa_group_id);
    if (rows.length < PAGE) return out;
  }
}

const MAX_IN = 300;

/**
 * Each wa_id's contact in the account, by `contacts.phone_normalized`
 * over `phoneVariants` (exact form first, then trunk-0 forms), as the
 * deal-room webhook matches a group member.
 */
async function matchContacts(
  admin: SupabaseClient,
  accountId: string,
  waIds: string[]
): Promise<Map<string, string>> {
  const variantsOf = new Map(waIds.map((w) => [w, phoneVariants(w)]));
  const all = [...new Set([...variantsOf.values()].flat())];
  const byPhone = new Map<string, string>();
  for (let i = 0; i < all.length; i += MAX_IN) {
    const { data, error } = await admin
      .from('contacts')
      .select('id, phone_normalized')
      .eq('account_id', accountId)
      .in('phone_normalized', all.slice(i, i + MAX_IN));
    if (error) {
      console.error('[groups] contact match failed', error);
      return new Map();
    }
    for (const r of (data ?? []) as Array<{
      id: string;
      phone_normalized: string | null;
    }>) {
      if (r.phone_normalized && !byPhone.has(r.phone_normalized)) {
        byPhone.set(r.phone_normalized, r.id);
      }
    }
  }
  const out = new Map<string, string>();
  for (const [waId, variants] of variantsOf) {
    const hit = variants.find((v) => byPhone.has(v));
    if (hit) out.set(waId, byPhone.get(hit)!);
  }
  return out;
}

/**
 * Write what Whapi says a group is: upsert `whatsapp_groups` on
 * (channel_id, wa_group_id), then upsert its participants and drop
 * whoever is no longer listed. `createdBy`
 * is sent only for a group we just created: the guard freezes it, so a
 * sync must leave an existing row's creator alone. `our_role` is left
 * out when our number is not in the list, so an existing row keeps it
 * (a left group stays left) and a new one takes the default `member`.
 * A snapshot that names nobody leaves the people and their count as they
 * are: gateways send one without its participants, and a group with
 * nobody in it has no number of ours to tell us. The icon URL is an expiring CDN link and is not stored.
 *
 * A group an admin deleted (`whatsapp_group_tombstones`) stays deleted:
 * nothing is written and the answer is `null`. A failed tombstone read
 * throws rather than risk bringing one back; every webhook caller
 * catches it.
 */
export async function persistGroupSnapshot(
  admin: SupabaseClient,
  channel: Pick<WhatsAppChannel, 'id' | 'accountId' | 'wabaId'>,
  group: Group,
  opts: { createdBy?: string } = {}
): Promise<WhatsappGroupRow | null> {
  if (!isGroupId(group.id)) throw new Error(`Not a group id: ${group.id}`);
  const mark = await admin
    .from('whatsapp_group_tombstones')
    .select('wa_group_id')
    .eq('account_id', channel.accountId)
    .eq('channel_id', channel.id)
    .eq('wa_group_id', group.id)
    .limit(1);
  if (mark.error) throw mark.error;
  if ((mark.data ?? []).length > 0) return null;
  const row: Record<string, unknown> = {
    account_id: channel.accountId,
    channel_id: channel.id,
    wa_group_id: group.id,
    name: group.name.slice(0, 200),
    description: group.description?.slice(0, 2048) ?? null,
    settings: parseGroupSettings(group.settings),
    synced_at: new Date().toISOString(),
  };
  const count = Math.max(group.participantsCount, group.participants.length);
  if (count > 0) row.participants_count = count;
  const role = ourRoleIn(group, normalizePhone(channel.wabaId ?? '') || null);
  if (role) row.our_role = role === 'member' ? 'member' : 'admin';
  if (opts.createdBy) row.created_by = opts.createdBy;

  const { data, error } = await admin
    .from('whatsapp_groups')
    .upsert(row, { onConflict: 'channel_id,wa_group_id' })
    .select(GROUP_COLUMNS)
    .single();
  if (error || !data) throw error ?? new Error('group upsert returned nothing');
  const saved = data as WhatsappGroupRow;

  const people = new Map<string, Group['participants'][number]>();
  for (const p of group.participants) if (p.waId) people.set(p.waId, p);
  const contacts = await matchContacts(admin, channel.accountId, [
    ...people.keys(),
  ]);
  // Upsert, then drop only who is no longer listed. Delete-all-then-
  // insert left the list empty between the two calls, and two saves of
  // one group (the create route and its `groups.post` webhook) collided
  // on the primary key, failing the create after WhatsApp had made it.
  if (people.size > 0) {
    const up = await admin.from('whatsapp_group_participants').upsert(
      [...people.values()].map((p) => ({
        group_id: saved.id,
        account_id: channel.accountId,
        wa_id: p.waId,
        contact_id: contacts.get(p.waId!) ?? null,
        role: p.role,
      })),
      { onConflict: 'group_id,wa_id' }
    );
    if (up.error) throw up.error;
  }
  // Paged: a group may hold more people than PostgREST answers at once.
  const gone: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const cur = await admin
      .from('whatsapp_group_participants')
      .select('wa_id')
      .eq('group_id', saved.id)
      .order('wa_id')
      .range(from, from + PAGE - 1);
    if (cur.error) throw cur.error;
    const rows = (cur.data ?? []) as Array<{ wa_id: string }>;
    for (const r of rows) if (!people.has(r.wa_id)) gone.push(r.wa_id);
    if (rows.length < PAGE) break;
  }
  // Dropping everyone here would have the next good snapshot INSERT them
  // again, and 219's AFTER INSERT trigger would hand back the manager
  // access an admin had removed. A real emptying arrives person by person
  // as `participants` events, which write the table themselves.
  if (people.size === 0 && gone.length > 0) {
    console.warn(
      `[groups] a snapshot of group ${saved.id} names nobody; kept its ${gone.length} participant(s)`
    );
    return saved;
  }
  for (let i = 0; i < gone.length; i += MAX_IN) {
    const del = await admin
      .from('whatsapp_group_participants')
      .delete()
      .eq('group_id', saved.id)
      .in('wa_id', gone.slice(i, i + MAX_IN));
    if (del.error) throw del.error;
  }
  return saved;
}
