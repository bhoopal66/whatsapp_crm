import type { ReactNode } from 'react';

import { AgentReviewsLayout } from '@/components/auth/admin-only-layout';

// Agent reviews (migration 401): team leaders review their teams' new
// agents; HR roles, admins and owners read the reviews. The guard runs on
// the server, so typing the URL gets the same answer as the hidden
// sidebar row; which reviews come back is RLS's call.
export default function Layout({ children }: { children: ReactNode }) {
  return <AgentReviewsLayout>{children}</AgentReviewsLayout>;
}
