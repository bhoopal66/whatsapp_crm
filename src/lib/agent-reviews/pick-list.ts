import type { CandidateCall, CandidateChat, Candidates } from './types';

/** The minute 412 chooses its 50 calls by. */
const SHORT_CALL_SECONDS = 60;

export type PickItem =
  ({ kind: 'call' } & CandidateCall) | ({ kind: 'chat' } & CandidateChat);

/**
 * The conversations a leader picks from, newest first, calls of under a
 * minute after all the rest: half of all recordings last about half a
 * minute, and the calls worth a review were lost between them.
 */
export function pickList({
  calls,
  chats,
}: Pick<Candidates, 'calls' | 'chats'>): PickItem[] {
  const short = (i: PickItem) =>
    i.kind === 'call' && (i.talk_seconds ?? 0) < SHORT_CALL_SECONDS;
  return [
    ...calls.map((c) => ({ ...c, kind: 'call' as const })),
    ...chats.map((c) => ({ ...c, kind: 'chat' as const })),
  ].sort(
    (a, b) =>
      Number(short(a)) - Number(short(b)) ||
      Date.parse(b.happened_at) - Date.parse(a.happened_at)
  );
}
