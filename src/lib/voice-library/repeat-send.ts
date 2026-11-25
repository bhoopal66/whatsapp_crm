/** The library's double-tap guard: which note went out last, and when. */
export interface LastSend {
  key: string;
  at: number;
}

const REPEAT_MS = 1500;

/** The same note again, while the picker is still closing. */
export function isRepeatSend(
  last: LastSend | null,
  key: string,
  now: number
): boolean {
  return last?.key === key && now - last.at < REPEAT_MS;
}

/** A send that failed sent nothing, so trying it again is no repeat. */
export function afterFailedSend(
  last: LastSend | null,
  key: string
): LastSend | null {
  return last?.key === key ? null : last;
}
