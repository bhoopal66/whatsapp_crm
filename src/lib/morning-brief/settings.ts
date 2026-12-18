/**
 * The morning brief's settings (453). On the server, whether the brief is
 * on in a workspace; on Settings → Staff alerts, the send and leader times
 * (pure).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

const TIME = /^(\d{2}):(\d{2})$/;
/** 453's CHECK: the leader alert goes out by 20:00. */
const LEADER_LATEST = 20 * 60;

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * The leader time once the send time changes. 453 requires the leader
 * time after the send time; when it no longer is, it moves to an hour
 * after the send time (by 20:00), so Save is not left disabled behind a
 * leader-time field the person cannot edit while the leader alert is off.
 */
export function leaderTimeAfterSend(
  sendTime: string,
  leaderTime: string
): string {
  const m = TIME.exec(sendTime);
  if (!m) return leaderTime;
  if (TIME.test(leaderTime) && leaderTime > sendTime) return leaderTime;
  const minutes = Math.min(
    Number(m[1]) * 60 + Number(m[2]) + 60,
    LEADER_LATEST
  );
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/**
 * Whether the morning brief is on in a workspace. Read with the service
 * role, by account id; a missing row, or any failure to read it, means
 * off. The brief's paid and sensitive steps (building a brief on demand,
 * customer voice notes sent to the speech service) run only while it is
 * on. Server-only.
 */
export async function morningBriefEnabled(
  admin: SupabaseClient,
  accountId: string
): Promise<boolean> {
  try {
    const { data, error } = await admin
      .from('morning_brief_settings')
      .select('enabled')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) {
      console.error(
        '[morning-brief] switch read failed:',
        error.code ?? error.message
      );
      return false;
    }
    return (data as { enabled?: unknown } | null)?.enabled === true;
  } catch {
    return false;
  }
}
