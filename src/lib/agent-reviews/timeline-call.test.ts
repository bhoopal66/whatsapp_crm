import { expect, it } from 'vitest';

import { recordingView } from '@/lib/pbx/timeline';

import { reviewedTimelineCall } from './timeline-call';

it('gives the player a reviewed call with its legal hold', () => {
  const call = (legal_hold: boolean) =>
    reviewedTimelineCall('c1', {
      call_id: 'c1',
      started_at: '2026-12-09T10:00:00Z',
      direction: 'inbound',
      talk_seconds: 725,
      state: 'done',
      reason: null,
      score: 7,
      reviewed_at: null,
      can_open: true,
      has_report: true,
      has_recording: true,
      legal_hold,
    });
  expect(call(true)).toMatchObject({
    id: 'c1',
    direction: 'inbound',
    startedAt: '2026-12-09T10:00:00Z',
    talkSeconds: 725,
    legalHold: true,
  });
  expect(call(false).legalHold).toBe(false);
  expect(recordingView(call(false))).toBe('player');
});
