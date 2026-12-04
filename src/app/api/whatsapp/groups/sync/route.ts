// ============================================================
// POST /api/whatsapp/groups/sync — pull every Whapi number's groups in
// from WhatsApp (admin and up). A group no longer listed is marked
// `left`, but only when that number's listing was complete: a capped or
// interrupted walk proves nothing about the groups it did not reach. Nor
// does an empty list while groups are known on the number: a gateway that
// has just re-paired answers 200 with none. It marks groups left only when
// a second Sync, ten minutes to an hour later, finds it still empty; until
// then the answer carries `incomplete: true`, as for any partial list.
// The listing is everything on the number, so a submission group (its
// own screens) and a group an admin deleted for good are skipped; both
// still count as listed, so a row of theirs is not marked left.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, assertSalesAccess } from '@/lib/auth/account';
import { canCreateGroupsOn, canSyncGroups } from '@/lib/groups/access';
import {
  GroupHttpError,
  groupErrorResponse,
  groupIdsOnChannel,
  persistGroupSnapshot,
  supabaseAdmin,
} from '@/lib/groups/server';
import { loadChannels } from '@/lib/whatsapp/channels';
import { listGroupsWithStatus } from '@/lib/whatsapp/groups';

export const maxDuration = 60;

/** Groups read per number; one more is asked for to detect a cut. */
export const SYNC_GROUPS_PER_CHANNEL = 300;
/** No new number is started after this; persisting stops at the hard stop. */
const START_BUDGET_MS = 45_000;
const HARD_STOP_MS = 52_000;

/** An empty list is believed on a second Sync this long after the first. */
const EMPTY_CONFIRM_MS = 10 * 60_000;
const EMPTY_STALE_MS = 60 * 60_000;
/** When each number was first seen empty. Memory only: a restart asks again. */
const emptySince = new Map<string, number>();

/** Whether an empty list of a number with known groups is to be believed. */
function confirmedEmpty(channelId: string): boolean {
  const now = Date.now();
  const first = emptySince.get(channelId);
  if (first === undefined || now - first > EMPTY_STALE_MS) {
    emptySince.set(channelId, now);
    return false;
  }
  return now - first >= EMPTY_CONFIRM_MS;
}

export async function POST() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    if (!canSyncGroups(ctx.role)) {
      throw new GroupHttpError(
        403,
        'not_allowed',
        'Only an admin can sync groups'
      );
    }
    const started = Date.now();
    const elapsed = () => Date.now() - started;
    const admin = supabaseAdmin();
    // loadChannels skips a number whose token will not decrypt.
    const channels = (await loadChannels(admin, ctx.accountId)).filter(
      (c) =>
        // Company numbers only (Whapi, company OpenWA). A personal number's
        // groups come from the import job (389) and live discovery: its
        // per-group gateway reads would eat this route's time budget
        // (OpenWA sorts first) before the Whapi company groups are reached.
        canCreateGroupsOn({
          provider: c.provider,
          is_personal: c.isPersonal,
        }) && c.status !== 'disconnected'
    );

    let synced = 0;
    let created = 0;
    let left = 0;
    let truncated = false;
    let incomplete = false;
    let done = 0;
    let firstFailure: unknown = null;
    /** Labels only: what the screen may name. */
    const failedNumbers: string[] = [];
    let failedGroups = 0;

    for (const channel of channels) {
      if (elapsed() > START_BUDGET_MS) {
        truncated = true;
        break;
      }
      const existing = await admin
        .from('whatsapp_groups')
        .select('id, wa_group_id, our_role')
        .eq('account_id', ctx.accountId)
        .eq('channel_id', channel.id);
      if (existing.error) throw existing.error;
      const known = (existing.data ?? []) as Array<{
        id: string;
        wa_group_id: string;
        our_role: string;
      }>;
      const knownIds = new Set(known.map((g) => g.wa_group_id));

      let listed;
      let skip: Set<string>;
      try {
        const [submissions, tombstones] = await Promise.all([
          groupIdsOnChannel(
            admin,
            'submission_groups',
            ctx.accountId,
            channel.id
          ),
          groupIdsOnChannel(
            admin,
            'whatsapp_group_tombstones',
            ctx.accountId,
            channel.id
          ),
        ]);
        skip = new Set([...submissions, ...tombstones]);
        listed = await listGroupsWithStatus({
          channel,
          maxGroups: SYNC_GROUPS_PER_CHANNEL + 1,
          // OpenWA reads group by group: stop before the route must.
          deadline: started + HARD_STOP_MS,
        });
      } catch (err) {
        // One number down must not stop the others. Without the skip
        // sets a number is not walked at all: it could bring groups back.
        console.error('[groups] sync listing failed', channel.id, err);
        firstFailure ??= err;
        failedNumbers.push(
          channel.label || channel.wabaId || 'WhatsApp number'
        );
        continue;
      }
      done++;
      let complete =
        listed.complete && listed.groups.length <= SYNC_GROUPS_PER_CHANNEL;
      if (!listed.complete) incomplete = true;
      if (listed.groups.length > 0) emptySince.delete(channel.id);
      else if (
        complete &&
        known.some((g) => g.our_role !== 'left') &&
        !confirmedEmpty(channel.id)
      ) {
        complete = false;
        incomplete = true;
        console.warn('[groups] sync: empty list not believed', channel.id);
      }
      const seen = new Set<string>();
      for (const group of listed.groups.slice(0, SYNC_GROUPS_PER_CHANNEL)) {
        if (elapsed() > HARD_STOP_MS) {
          complete = false;
          break;
        }
        seen.add(group.id);
        if (skip.has(group.id)) continue;
        try {
          const saved = await persistGroupSnapshot(admin, channel, group);
          if (!saved) continue;
          synced++;
          if (!knownIds.has(group.id)) created++;
        } catch (err) {
          failedGroups++;
          console.error('[groups] sync persist failed', group.id, err);
        }
      }
      if (!complete) {
        truncated = true;
        continue;
      }
      const gone = known
        .filter((g) => g.our_role !== 'left' && !seen.has(g.wa_group_id))
        .map((g) => g.id);
      if (gone.length > 0) {
        const upd = await admin
          .from('whatsapp_groups')
          .update({ our_role: 'left' })
          .eq('account_id', ctx.accountId)
          .in('id', gone);
        if (upd.error) console.error('[groups] mark left failed', upd.error);
        else left += gone.length;
      }
    }

    if (done === 0 && firstFailure) throw firstFailure;
    return NextResponse.json({
      synced,
      created,
      left,
      truncated,
      channels: done,
      failedNumbers,
      failedGroups,
      ...(incomplete ? { incomplete } : {}),
    });
  } catch (err) {
    return groupErrorResponse(err);
  }
}
