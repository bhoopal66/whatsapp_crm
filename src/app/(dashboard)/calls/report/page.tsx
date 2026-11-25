import { Suspense } from 'react';

import { CallReports } from '@/components/calls/report/call-reports';

/**
 * /calls/report — the Call report (module 015): every employee's calls
 * and minutes by hour or day, a day, week, month or custom days at a
 * time (migration 340), and the report of migration 119 as its Analysis
 * tab. Every staff member with the Calls screen; SQL scopes the figures
 * (own calls, a leader's teams, the workspace). The Calls layout above
 * turns a bank guest away.
 */
export default function CallReportPage() {
  return (
    <Suspense
      fallback={<div className="bg-muted m-6 h-40 animate-pulse rounded-xl" />}
    >
      <CallReports />
    </Suspense>
  );
}
