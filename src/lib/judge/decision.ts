/**
 * The person's final decision, for the weekly precision (migration 247):
 * after 220's intake_file / intake_file_new_case has returned, the route
 * calls this. `desk_jev_decide_from_item` reads what was filed (kind,
 * the case's bank, doc key, case) and marks the item's latest judgments
 * right or wrong. An additive hook: it never changes the item, the case
 * or the filing, and it never throws, so filing never fails because of
 * it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { JudgeStore } from './store';

export async function recordJudgeDecision(
  db: Pick<SupabaseClient, 'rpc'>,
  actor: string,
  account: string,
  itemId: string
): Promise<void> {
  try {
    await new JudgeStore(db).decideFromItem(actor, account, itemId);
  } catch (err) {
    const e = err as { fn?: string; code?: string | null; reason?: string };
    console.error(
      `[judge] decision not recorded (${e.reason ?? e.code ?? (err instanceof Error ? err.name : '-')})`
    );
  }
}

/**
 * The same for a tray document (migration 250): after 230's
 * desk_tray_file ('filed'), desk_tray_resolve or desk_tray_dismiss has
 * returned, `desk_jev_tray_decide` reads what happened (the case, its
 * bank and doc key; or dismissed = no case) and marks the latest
 * judgments right or wrong. Additive, never throws: filing or dismissing
 * never fails because of it.
 */
export async function recordTrayJudgeDecision(
  db: Pick<SupabaseClient, 'rpc'>,
  actor: string,
  account: string,
  trayId: string
): Promise<void> {
  try {
    await new JudgeStore(db).decideFromTray(actor, account, trayId);
  } catch (err) {
    const e = err as { fn?: string; code?: string | null; reason?: string };
    console.error(
      `[judge] tray decision not recorded (${e.reason ?? e.code ?? (err instanceof Error ? err.name : '-')})`
    );
  }
}
