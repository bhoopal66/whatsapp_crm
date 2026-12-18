import type { ReactNode } from 'react';

import { AdminOnlyLayout } from '@/components/auth/admin-only-layout';

// Call quality covers every person's coaching scores in the account:
// owners and admins only. The guard runs on the server, so a typed URL
// gets the same answer as a hidden link; the API route and
// call_quality_report (migration 459) refuse anyone else as well.
export default function Layout({ children }: { children: ReactNode }) {
  return <AdminOnlyLayout>{children}</AdminOnlyLayout>;
}
