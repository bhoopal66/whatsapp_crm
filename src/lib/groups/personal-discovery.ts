// ============================================================
// A message in a group the CRM does not know yet, on a staff member's
// personal OpenWA number (388): the phone was in the group long before
// the CRM, and nobody syncs a personal number. The group's metadata is
// fetched straight from OpenWA (credentials only, not the gateway
// facade) and stored through `persistGroupSnapshot`, whose trigger
// stamps `personal_owner_id`; the message is then kept.
//
// Bounded: one fetch per (number, group) per DISCOVERY_RETRY_MS, success
// or not, and at most MAX_DISCOVERIES_PER_CALL per discoverer (one is
// made per webhook call or queued event). A deleted group (tombstone,
// 173) or a submission group (299) is never fetched. Never throws: a
// failure logs a code only, and that message is dropped as before.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { getGroup, type OpenWAGroupCreds } from '@/lib/whatsapp/openwa-groups';
import { isGroupId } from '@/lib/whatsapp/groups';

import { persistGroupSnapshot } from './server';
import { submissionGroupIds } from './submission-ids';
import type { GroupChannel } from './inbound';

export const DISCOVERY_RETRY_MS = 10 * 60_000;
export const MAX_DISCOVERIES_PER_CALL = 3;

/** `${numberId}:${waGroupId}` → when a fetch last started. Memory only. */
const lastTried = new Map<string, number>();

/** Test-only. */
export function resetGroupDiscovery(): void {
  lastTried.clear();
}

function codeOf(err: unknown): string {
  const e = err as { code?: unknown; status?: unknown; name?: unknown } | null;
  return String(e?.code ?? e?.status ?? e?.name ?? 'unknown').slice(0, 40);
}

export type UnknownGroupDiscoverer = (waGroupIds: string[]) => Promise<void>;

/**
 * A discoverer for one personal number. `loadCreds` is called only when
 * a fetch is due; it may throw (a token that will not decrypt).
 */
export function personalGroupDiscoverer(
  admin: SupabaseClient,
  channel: GroupChannel,
  loadCreds: () => OpenWAGroupCreds,
  deps: { fetchGroup?: typeof getGroup; now?: () => number } = {}
): UnknownGroupDiscoverer {
  const fetchGroup = deps.fetchGroup ?? getGroup;
  const now = deps.now ?? Date.now;
  let budget = MAX_DISCOVERIES_PER_CALL;
  return async (waGroupIds) => {
    try {
      const t = now();
      for (const [key, at] of lastTried) {
        if (t - at >= DISCOVERY_RETRY_MS) lastTried.delete(key);
      }
      const due = [...new Set(waGroupIds)].filter(
        (id) => isGroupId(id) && !lastTried.has(`${channel.id}:${id}`)
      );
      if (due.length === 0 || budget <= 0) return;

      const [marks, submission] = await Promise.all([
        admin
          .from('whatsapp_group_tombstones')
          .select('wa_group_id')
          .eq('account_id', channel.accountId)
          .eq('channel_id', channel.id)
          .in('wa_group_id', due),
        submissionGroupIds(admin, channel.accountId, due, channel.id),
      ]);
      if (marks.error) throw marks.error;
      const skip = new Set([
        ...((marks.data ?? []) as Array<{ wa_group_id: string }>).map(
          (r) => r.wa_group_id
        ),
        ...submission,
      ]);

      let creds: OpenWAGroupCreds | null = null;
      for (const id of due) {
        if (skip.has(id)) continue;
        if (budget <= 0) break;
        budget--;
        lastTried.set(`${channel.id}:${id}`, t);
        try {
          creds ??= loadCreds();
          const group = await fetchGroup(creds, id);
          await persistGroupSnapshot(admin, channel, group);
        } catch (err) {
          console.warn(
            `[groups-webhook] personal group discovery failed on channel ${channel.id}: ${codeOf(err)}`
          );
        }
      }
    } catch (err) {
      console.warn(
        `[groups-webhook] personal group discovery skipped on channel ${channel.id}: ${codeOf(err)}`
      );
    }
  };
}
