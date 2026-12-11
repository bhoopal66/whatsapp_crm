/** The automatic call reviews (413) on the real service-role client, for
 *  the automations cron. Server-only. */
import { shutdownSignal } from '@/lib/metrics/shutdown';
import { pbxServiceDb } from '@/lib/pbx/admin';

import { runAutoReviews, type AutoReviewRun } from './auto-run';

export function runAutoReviewsNow(): Promise<AutoReviewRun> {
  return runAutoReviews({ db: pbxServiceDb(), signal: shutdownSignal() });
}
