import { afterEach, expect, it, vi } from 'vitest';

import {
  markShuttingDown,
  resetShutdownForTests,
} from '@/lib/metrics/shutdown';

import { runAutoReviews } from './auto-run';
import { runAutoReviewsNow } from './auto-server';

vi.mock('@/lib/pbx/admin', () => ({ pbxServiceDb: () => 'service db' }));
vi.mock('./auto-run', () => ({ runAutoReviews: vi.fn() }));

afterEach(resetShutdownForTests);

// Next's exit waits for this job: without the signal a restart during a
// review kept the site down until systemd killed it after 90 seconds.
it('runs on the service role and stops with the app', () => {
  void runAutoReviewsNow();
  const deps = vi.mocked(runAutoReviews).mock.calls[0]![0];
  expect(deps.db).toBe('service db');
  expect(deps.signal?.aborted).toBe(false);
  markShuttingDown();
  expect(deps.signal?.aborted).toBe(true);
});
