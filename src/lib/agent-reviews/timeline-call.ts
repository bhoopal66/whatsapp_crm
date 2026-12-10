import type { TimelineCall } from '@/lib/pbx/timeline';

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
