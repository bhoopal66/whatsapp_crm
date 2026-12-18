/**
 * Settings → Staff alerts, the morning brief (453): the send and leader
 * times. Pure.
 */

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
