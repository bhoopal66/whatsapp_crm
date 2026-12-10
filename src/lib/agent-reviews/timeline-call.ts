import type { TimelineCall } from '@/lib/pbx/timeline';

import type { AutoReviewCall } from './auto-types';
import type { CandidateCall } from './types';

/** A call of these screens in the shape the recording player takes. */
export function timelineCall(c: CandidateCall): TimelineCall {
  return {
    id: c.id,
    direction: c.direction,
    status: c.status ?? 'answered',
    startedAt: c.happened_at,
    answeredAt: null,
    ringSeconds: null,
    talkSeconds: c.talk_seconds,
    userId: null,
    userName: null,
    disposition: null,
    notes: null,
    recordingState: c.recording_state ?? 'fetched',
  };
}

/** One of the automatic reviews (413), with its legal hold: an owner or
 *  admin can place or lift one in the player. */
export function reviewedTimelineCall(
  id: string,
  c: AutoReviewCall
): TimelineCall {
  return {
    ...timelineCall({
      id,
      happened_at: c.started_at,
      direction: c.direction,
      talk_seconds: c.talk_seconds,
    }),
    legalHold: c.legal_hold,
  };
}
