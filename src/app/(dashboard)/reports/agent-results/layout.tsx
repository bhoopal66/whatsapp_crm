import type { ReactNode } from 'react';

import { AdminOnlyLayout } from '@/components/auth/admin-only-layout';

// Agent results cover every person's outcomes in the account: owners
// and admins only. The guard runs on the server, so a typed URL gets
// the same answer as a hidden link; the API route and
// agent_results_report (migration 419) refuse anyone else as well.
export default function Layout({ children }: { children: ReactNode }) {
  return <AdminOnlyLayout>{children}</AdminOnlyLayout>;
}
