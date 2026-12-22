/**
 * The header that keeps the status the app answered with when the answer
 * leaves as a 503 (see passable-status.ts).
 */
export const APP_STATUS_HEADER = 'x-app-status';

/**
 * The status our route answered with. Read this instead of `res.status`
 * wherever a 502 or 504 of ours means something of its own: on the wire
 * both are a 503.
 */
export function appStatus(res: Pick<Response, 'status' | 'headers'>): number {
  const own = Number(res.headers?.get(APP_STATUS_HEADER));
  return own === 502 || own === 504 ? own : res.status;
}
