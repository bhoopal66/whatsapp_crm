/**
 * Retries of group files whose processing threw (migration 372): a file
 * recorded 'failed' (storage, the RPC, the network) is run again through
 * `processGroupFile`, the inbound hook's own path, after 5, 15 and 40
 * minutes. One that still fails stays 'failed' on the Group wall.
 *
 * The schedule is SQL's (372's `desk_group_retry_delay` and its trigger);
 * `GROUP_RETRY_DELAYS_MIN` mirrors it, change both. The claim counts a
 * retry and moves its time on before the re-run, so a run that dies
 * mid-way costs that retry and never loops.
 *
 * Re-running is safe by design: the intake item id and idempotency key
 * derive from the account and the WhatsApp message id, so a file the
 * failed attempt did submit is replayed, not filed twice; and a replayed
 * item is never answered, while a first filing's reply still needs the
 * won `claimReply`, so a group gets at most one reply per file.
 *
 * Never throws (the automations cron runs it inside `after()`); logs carry
 * codes and counts only, never a phone, a caption or a link.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  CHANNEL_COLUMNS,
  toChannel,
  type ChannelRow,
} from '@/lib/whatsapp/channels';

import { processGroupFile, type GroupFileDeps } from './group-intake';
import {
  DeskGroupIntakeStore,
  type GroupRetryClaim,
} from './group-intake-store';

/** 372's `desk_group_retry_delay`: the wait before retry 1, 2 and 3. */
export const GROUP_RETRY_DELAYS_MIN = [5, 15, 40] as const;

/** At most this many retries per run. */
export const GROUP_RETRY_BATCH = 10;

/**
 * No row is claimed after this. Rows are claimed one at a time, just
 * before their re-run, because a claim spends one of the three retries:
 * a row the budget does not reach keeps its retry for the next run.
 */
export const GROUP_RETRY_BUDGET_MS = 30_000;

/** The wait before retry `attempt` (1-based); null once there is none. */
export function groupRetryDelayMs(attempt: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 1) return null;
  const minutes = GROUP_RETRY_DELAYS_MIN[attempt - 1];
  return minutes === undefined ? null : minutes * 60_000;
}

export interface GroupRetrySummary {
  claimed: number;
  rerun: number;
  /** The number or its group is gone, or the budget ran out. */
  skipped: number;
  failed: number;
}

export interface GroupRetryDeps {
  /** Service role. */
  admin: GroupFileDeps['admin'];
  store?: Pick<DeskGroupIntakeStore, 'claimRetries'>;
  process?: typeof processGroupFile;
  now?: () => number;
  budgetMs?: number;
}

function code(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const c = (err as { code?: unknown }).code;
    if (typeof c === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(c)) return c;
  }
  return err instanceof Error ? err.name : 'unknown';
}

export async function runGroupIntakeRetry(
  deps: GroupRetryDeps
): Promise<GroupRetrySummary> {
  const summary: GroupRetrySummary = {
    claimed: 0,
    rerun: 0,
    skipped: 0,
    failed: 0,
  };
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.budgetMs ?? GROUP_RETRY_BUDGET_MS);
  const store =
    deps.store ??
    new DeskGroupIntakeStore(deps.admin as unknown as SupabaseClient);
  const run = deps.process ?? processGroupFile;

  for (let i = 0; i < GROUP_RETRY_BATCH && now() < deadline; i += 1) {
    let claim: GroupRetryClaim | undefined;
    try {
      [claim] = await store.claimRetries(1);
    } catch (err) {
      console.error(`[desk-group] retry claim failed: ${code(err)}`);
      break;
    }
    if (!claim) break;
    summary.claimed += 1;
    if (!claim.channelId) {
      summary.skipped += 1;
      continue;
    }
    try {
      const row = await deps.admin
        .from('whatsapp_config')
        .select(CHANNEL_COLUMNS)
        .eq('id', claim.channelId)
        .eq('account_id', claim.accountId)
        .maybeSingle();
      if (row.error) throw row.error;
      if (!row.data) {
        summary.skipped += 1;
        continue;
      }
      const config = row.data as unknown as ChannelRow;
      await run(
        {
          admin: deps.admin,
          channel: { id: config.id, accountId: config.account_id },
          // A thunk, as on the inbound path: it decrypts, and only a
          // reply needs it.
          loadChannel: () => toChannel(config),
        },
        { id: claim.waMessageId, waGroupId: claim.waGroupId }
      );
      summary.rerun += 1;
    } catch (err) {
      summary.failed += 1;
      console.error(
        `[desk-group] retry failed for ${claim.groupMessageId}: ${code(err)}`
      );
    }
  }
  return summary;
}
