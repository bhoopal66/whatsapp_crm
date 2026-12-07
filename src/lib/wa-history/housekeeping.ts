/**
 * WhatsApp history import housekeeping (migration 400), run hourly by the
 * automations cron with the service role:
 *
 * 1. `wa_history_import_fail_stale()` marks as failed an import still
 *    queued after 3 hours, or running with no heartbeat for 10 minutes or
 *    for 6 hours in all, so it stops holding its staging.
 * 2. `wa_history_stale_staging()` lists the staged uploads (the whole
 *    phone backup, its key file, wa.db and the media zip) of an import
 *    that has ended, or of no import, and they are removed. Those files
 *    carry every chat on the phone, not just the customer's.
 * 3. `wa_history_orphan_media()` lists customer media no history row
 *    names any more (a deleted contact's rows cascade away, its objects
 *    do not), and they are removed.
 * 4. The extractor client's own temp directories under
 *    WA_HISTORY_WORK_DIR older than six hours (a restart mid-import leaves
 *    them) are removed; only counts are reported.
 *
 * Objects are removed through the storage API: deleting the
 * storage.objects row alone would leave the bytes. Each step runs even if
 * an earlier one failed; a failed listing or remove is reported, and the
 * next run picks up what is left.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sweepStaleWaHistoryTempDirs,
  type WaHistoryTempSweep,
} from './extractor-client';

export const WA_HISTORY_MEDIA_BUCKET = 'wa-history-media';
export const WA_HISTORY_STAGING_BUCKET = 'wa-history-staging';

/** Listed per run (the SQL caps it at 1000); the next run takes the rest. */
export const WA_HISTORY_SWEEP_LIMIT = 500;
/** Storage removes take a bounded list. */
const REMOVE_BATCH = 100;

export interface WaHistorySweepSummary {
  found: number;
  deleted: number;
  /** Paths a failed remove left for the next run. */
  failed: string[];
}

export interface WaHistoryHousekeepingSummary {
  /** Imports marked failed as stale. */
  staleImports?: number;
  staging?: WaHistorySweepSummary;
  orphans?: WaHistorySweepSummary;
  /** Stale temp directories of the extractor client, as counts. */
  tempDirs?: WaHistoryTempSweep;
  /** Step name to error message. */
  errors: Record<string, string>;
}

type Admin = Pick<SupabaseClient, 'rpc' | 'storage'>;

async function sweep(
  admin: Admin,
  lister: 'wa_history_stale_staging' | 'wa_history_orphan_media',
  bucket: string
): Promise<WaHistorySweepSummary> {
  const { data, error } = await admin.rpc(lister, {
    p_limit: WA_HISTORY_SWEEP_LIMIT,
  });
  if (error) throw new Error(`${lister} failed: ${error.message}`);
  const names = (Array.isArray(data) ? data : []).filter(
    (n): n is string => typeof n === 'string' && n !== ''
  );
  const summary: WaHistorySweepSummary = {
    found: names.length,
    deleted: 0,
    failed: [],
  };
  const storage = admin.storage.from(bucket);
  for (let i = 0; i < names.length; i += REMOVE_BATCH) {
    const batch = names.slice(i, i + REMOVE_BATCH);
    try {
      // One retry: a storage blip should not leave a backup behind.
      let result = await storage.remove(batch);
      if (result.error) result = await storage.remove(batch);
      if (result.error) summary.failed.push(...batch);
      else summary.deleted += result.data?.length ?? 0;
    } catch {
      summary.failed.push(...batch);
    }
  }
  return summary;
}

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** One pass of all four steps, in order. Never throws. */
export async function runWaHistoryHousekeeping(
  admin: Admin,
  opts: { sweepTempDirs?: () => Promise<WaHistoryTempSweep> } = {}
): Promise<WaHistoryHousekeepingSummary> {
  const summary: WaHistoryHousekeepingSummary = { errors: {} };
  // First: an import it fails releases its staging to the step after.
  try {
    const { data, error } = await admin.rpc('wa_history_import_fail_stale');
    if (error) throw new Error(error.message);
    summary.staleImports = Number(data ?? 0);
  } catch (err) {
    summary.errors.staleImports = message(err);
  }
  try {
    summary.staging = await sweep(
      admin,
      'wa_history_stale_staging',
      WA_HISTORY_STAGING_BUCKET
    );
  } catch (err) {
    summary.errors.staging = message(err);
  }
  try {
    summary.orphans = await sweep(
      admin,
      'wa_history_orphan_media',
      WA_HISTORY_MEDIA_BUCKET
    );
  } catch (err) {
    summary.errors.orphans = message(err);
  }
  // Counts only, never a path.
  try {
    const temp = await (opts.sweepTempDirs ?? sweepStaleWaHistoryTempDirs)();
    summary.tempDirs = temp;
    if (temp.removed > 0)
      console.info(
        `[wa-history] housekeeping: stale temp dirs removed=${temp.removed}`
      );
    if (temp.failed > 0)
      summary.errors.tempDirs = `${temp.failed} stale temp dir(s) not removed`;
  } catch {
    summary.errors.tempDirs = 'temp dir sweep failed';
  }
  return summary;
}
